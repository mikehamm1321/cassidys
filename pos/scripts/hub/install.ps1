# M10-T03c: install (or re-install) Cassidy's POS on the shop hub. docs/runbooks/hub-install.md.
#
# Without -Apply it only checks the PC and prints what it would do: nothing is changed. With
# -Apply (as an administrator, ON THE SHOP HUB) it changes Windows settings, so it is never run
# on a development PC or by an agent (human gate H-PROD: the owner decides when).
#
#   powershell -ExecutionPolicy Bypass -File scripts\hub\install.ps1                 # dry run
#   powershell -ExecutionPolicy Bypass -File scripts\hub\install.ps1 -Apply          # install
#
# What -Apply does, in order (each step says so; a failed step stops the install):
#   0. pnpm at the version in package.json (npm install -g pnpm@<it>), if missing or another
#      major. The checks before it need Node.js (.node-version's major), Git and PostgreSQL's
#      tools (their folder goes into .env as PG_BIN).
#   1. Folders <DataDir>\cert and <DataDir>\logs (SYSTEM and Administrators only); the release
#      folder read-only for other users, its .env SYSTEM and Administrators only.
#   2. The hub certificate (once): a root "Cassidy's Hub Root" whose private key is deleted
#      right after it signs the hub certificate (it can sign nothing else), the hub certificate
#      (825 days) for the hub's names and addresses, cert\hub.pfx (AES-256) with a random
#      passphrase in cert\hub.pass, cert\cassidys-hub-root.cer for the terminals
#      (scripts\hub\trust-hub.ps1) and .pem for the hub's own programs (NODE_EXTRA_CA_CERTS).
#   3. The hub's settings in .env (other lines kept, no value printed).
#   4. A backup of the database, if it exists yet (pre-upgrade-<db>_<time>.dump, kept 30 days),
#      before anything is stopped or migrated. Then stops the hub and the print service if they
#      run (a re-install), pauses the schedules (step 9 registers them again); then pnpm install
#      --frozen-lockfile, pnpm build, the printer helper.
#   5. pnpm db:migrate (additive migrations only).
#   If any step from 4 on fails after the schedules were paused, they are resumed and the hub
#   and print service started again (as upgrade.ps1 does), so backups and the monitor never
#   stay off without anyone knowing.
#   6. Never sleep on mains power (powercfg).
#   7. Tasks "CassidysPOS Hub" and "CassidysPOS Printing": at boot, as SYSTEM, each through
#      scripts\hub\run-service.ps1, which restarts the program 10 s after any stop and keeps
#      the logs in <DataDir>\logs.
#   8. Firewall: the hub's port from the local subnet only, on Private and Domain networks.
#   9. Backups and the monitor: scripts\backup\install-schedule.ps1.
#  10. Starts both tasks (they wait, restarting, until `pnpm hub:setup location` has run).
# Not done here: installing Node.js, Git or PostgreSQL (official installers), the database and
# its user (DATABASE_URL in .env), and the first-time setup (pnpm hub:setup; printed at the end).
param(
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$DataDir = 'C:\CassidysHub',
  [string[]]$HubNames = @(),
  [int]$Port = 443,
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release.ps1')
$problems = New-Object System.Collections.Generic.List[string]
$certDir = Join-Path $DataDir 'cert'
$logDir = Join-Path $DataDir 'logs'
$envFile = Join-Path $Repo '.env'
# Well-known accounts by SID, so a Windows in another language works the same.
$SYSTEM = '*S-1-5-18'; $ADMINS = '*S-1-5-32-544'; $USERS = '*S-1-5-32-545'

function Step([string]$Text, [scriptblock]$Do) {
  if ($Apply) { Say "DO:   $Text"; & $Do } else { Say "PLAN: $Text" }
}
function Acl([string]$Path, [string[]]$Grants) {
  icacls $Path /inheritance:r /grant:r @Grants | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Path" }
}

# ---- checks (read only, both modes) -------------------------------------------------------
Say "Cassidy's POS hub install ($(if ($Apply) { 'APPLY' } else { 'dry run: nothing is changed' }))"
Say "Release folder: $Repo"
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { $problems.Add('Run as an administrator (needed for -Apply).') }

# Node.js: at least the major in .node-version (the version the code is built and tested on).
$wantNode = (Get-Content (Join-Path $Repo '.node-version') -Raw).Trim().TrimStart('v').Split('.')[0]
$node = Get-Command node -ErrorAction SilentlyContinue
$nodeOk = $false
if ($null -eq $node) { $problems.Add("Node.js is missing: install Node.js $wantNode LTS or newer from nodejs.org, then open a new PowerShell.") }
else {
  $v = [version](& node --version).TrimStart('v')
  if ($v.Major -lt [int]$wantNode) { $problems.Add("Node.js $v is too old: install Node.js $wantNode LTS or newer from nodejs.org (the version in .node-version).") }
  else { Say "ok    Node.js $v"; $nodeOk = $true }
}

# pnpm: exactly the version in package.json's packageManager, from npm (Node 26 has no corepack).
# Missing or another major: the install puts it in (step 1); nothing to fix by hand.
$pnpmPlan = $null
if ($nodeOk) {
  $have = ''
  if (Get-Command pnpm -ErrorAction SilentlyContinue) { $have = [string](& pnpm --version 2>$null) }
  $pnpmPlan = (& node (Join-Path $Repo 'scripts\hub\prereqs.mjs') pnpm --installed "$have") | ConvertFrom-Json
  if ($pnpmPlan.action -eq 'ok') { Say "ok    $($pnpmPlan.reason)" }
  else { Say "note  $($pnpmPlan.reason): the install runs $($pnpmPlan.command)" }
}

# Git: upgrade.ps1 and rollback.ps1 switch releases with it.
if ($null -eq (Get-Command git -ErrorAction SilentlyContinue)) {
  $problems.Add('Git is missing: install Git for Windows (git-scm.com, the default choices), then open a new PowerShell. Upgrades and rollbacks need it.')
} else { Say "ok    $(& git --version)" }

$pg = Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $pg) { $problems.Add('PostgreSQL is not installed as a Windows service.') }
else { Say "ok    PostgreSQL service $($pg.Name) is $($pg.Status)" }

# The PostgreSQL tools the backups use (pg_dump, pg_restore, psql). The scheduled tasks run as
# SYSTEM, whose PATH does not have them: the folder found here goes into .env as PG_BIN.
$pgBin = $null
if ($nodeOk) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $found = & node --env-file-if-exists=$envFile (Join-Path $Repo 'scripts\backup\pg-tools.mjs') --print-bin --native-only 2>&1
    $foundOk = $LASTEXITCODE -eq 0
  } finally { $ErrorActionPreference = $previous }
  $lines = @($found | ForEach-Object { [string]$_ })
  if ($foundOk) { $pgBin = $lines[-1].Trim(); Say "ok    PostgreSQL tools in $pgBin" }
  else { $problems.Add("The PostgreSQL tools were not found, so backups could not run. $($lines -join ' ')") }
}

# .env: only whether the keys are there, never their values. Read as UTF-8 (no byte-order mark).
$envKeys = @{}
if (Test-Path $envFile) {
  foreach ($line in [IO.File]::ReadAllLines($envFile, [Text.UTF8Encoding]::new($false))) {
    if ($line -match '^\s*([A-Z_][A-Z0-9_]*)\s*=') { $envKeys[$Matches[1]] = $true }
  }
}
foreach ($key in @('DATABASE_URL', 'LOCATION_ID')) {
  if (-not $envKeys.ContainsKey($key)) { $problems.Add("$key is not set in $envFile.") }
}

try {
  $bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop
  if ($bl.ProtectionStatus -eq 'On') { Say "ok    BitLocker is on for $($env:SystemDrive)" }
  else { $problems.Add("BitLocker is off for $($env:SystemDrive): turn it on so a stolen hub does not give away the database (threat model).") }
} catch { Say "note  BitLocker status unknown (needs an administrator, or BitLocker is not available on this edition)" }

# The firewall rule opens the port on Private and Domain networks only: a network Windows calls
# Public would leave every terminal outside.
$public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
foreach ($n in $public) {
  $problems.Add("The network '$($n.Name)' is Public: make the shop network Private (Settings > Network) so terminals can reach the hub.")
}

# Names may arrive as one comma-separated string (powershell -File); loopback is always on the
# certificate, so the hub's own programs (the monitor) can check it over HTTPS.
$HubNames = @($HubNames | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($HubNames.Count -eq 0) {
  $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    ForEach-Object { $_.IPAddress })
  $HubNames = @($env:COMPUTERNAME) + $ips
}
$certNames = @($HubNames + @('localhost', '127.0.0.1') | Select-Object -Unique)
Say "Certificate names and addresses: $($certNames -join ', ')"

if ($problems.Count -gt 0) {
  Say ''
  Say 'Fix before installing:'
  foreach ($p in $problems) { Say "  - $p" }
  if ($Apply) { throw 'Install stopped: fix the items above first.' }
}

# ---- install ------------------------------------------------------------------------------
Say ''
if ($null -ne $pnpmPlan -and $pnpmPlan.action -ne 'ok') {
  Step "pnpm $($pnpmPlan.version): $($pnpmPlan.command)" {
    Invoke-Checked 'npm install -g pnpm' { npm install -g "pnpm@$($pnpmPlan.version)" }
    # npm's global folder joins PATH for new windows only: add it for the rest of this one.
    $prefix = ([string](& npm prefix -g)).Trim()
    $env:Path = "$prefix;$env:Path"
    $now = [string](& pnpm --version)
    if (-not $now.StartsWith("$($pnpmPlan.version.Split('.')[0]).")) { throw "pnpm $($pnpmPlan.version) did not install (pnpm --version says '$now')" }
    Say "      pnpm $now"
  }
}
Step "folders $certDir and $logDir (SYSTEM, Administrators); the release folder read-only for others, .env SYSTEM and Administrators only" {
  foreach ($dir in @($certDir, $logDir)) {
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    Acl $dir @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F")
  }
  # The tasks run the release folder's code as SYSTEM: nobody else may change it.
  Acl $Repo @("${SYSTEM}:(OI)(CI)F", "${ADMINS}:(OI)(CI)F", "${USERS}:(OI)(CI)RX")
  Acl $envFile @("${SYSTEM}:F", "${ADMINS}:F")
}

$pfx = Join-Path $certDir 'hub.pfx'
$pass = Join-Path $certDir 'hub.pass'
$rootCer = Join-Path $certDir 'cassidys-hub-root.cer'
# The root is public: its PEM copy sits where every program on the hub can read it.
$rootPem = Join-Path $DataDir 'cassidys-hub-root.pem'
if (Test-Path $pfx) {
  Say "keep  the hub certificate in $pfx (delete it and run again to make a new one; terminals then need the new root)"
} else {
  Step "the hub certificate for $($certNames -join ', '), and the root for the terminals" {
    # A new root replaces any earlier one on the hub.
    Get-ChildItem Cert:\LocalMachine\Root, Cert:\LocalMachine\My |
      Where-Object { $_.Subject -eq "CN=Cassidy's Hub Root" } | Remove-Item
    $root = New-SelfSignedCertificate -Type Custom -Subject "CN=Cassidy's Hub Root" `
      -KeyUsage CertSign, CRLSign, DigitalSignature -KeyExportPolicy NonExportable `
      -TextExtension @('2.5.29.19={critical}{text}ca=1&pathlength=0') `
      -NotAfter (Get-Date).AddYears(10) -CertStoreLocation 'Cert:\LocalMachine\My'
    $sanParts = foreach ($n in $certNames) {
      if ($n -match '^\d{1,3}(\.\d{1,3}){3}$') { "IPAddress=$n" } else { "DNS=$n" }
    }
    # 825 days: the longest every browser and phone accepts. Renew before it ends (runbook).
    $hub = New-SelfSignedCertificate -Type Custom -Subject "CN=$($certNames[0])" -Signer $root `
      -TextExtension @("2.5.29.17={text}$($sanParts -join '&')", '2.5.29.37={text}1.3.6.1.5.5.7.3.1') `
      -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(825) -CertStoreLocation 'Cert:\LocalMachine\My'
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $secret = [Convert]::ToBase64String($bytes)
    [IO.File]::WriteAllText($pass, $secret)
    Export-PfxCertificate -Cert $hub -FilePath $pfx -CryptoAlgorithmOption AES256_SHA256 `
      -Password (ConvertTo-SecureString $secret -AsPlainText -Force) | Out-Null
    Export-Certificate -Cert $root -FilePath $rootCer | Out-Null
    $pem = "-----BEGIN CERTIFICATE-----`n" +
      [Convert]::ToBase64String($root.RawData, 'InsertLineBreaks') + "`n-----END CERTIFICATE-----`n"
    [IO.File]::WriteAllText($rootPem, $pem)
    Import-Certificate -FilePath $rootCer -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
    # The root's private key goes: it has signed the hub certificate and can sign nothing else.
    Remove-Item -Path "Cert:\LocalMachine\My\$($root.Thumbprint)" -DeleteKey
    Remove-Item -Path "Cert:\LocalMachine\My\$($hub.Thumbprint)" -DeleteKey
    # Node must be able to load the file the hub will use (passphrase via the environment only).
    $env:CASSIDYS_PFX_CHECK = $secret
    node -e "require('tls').createSecureContext({ pfx: require('fs').readFileSync(process.argv[1]), passphrase: process.env.CASSIDYS_PFX_CHECK })" $pfx
    $ok = $LASTEXITCODE -eq 0
    Remove-Item Env:\CASSIDYS_PFX_CHECK
    $secret = $null
    if (-not $ok) { throw "Node cannot load ${pfx}: the hub would not start with it" }
    Say "      root fingerprint: $($root.Thumbprint) (write it down for the terminals)"
    Say "      terminals: copy $rootCer and run trust-hub.ps1 -CertFile <it> -Thumbprint $($root.Thumbprint) -Apply on each"
  }
}

function Set-EnvValue([string]$Key, [string]$Value) {
  $utf8 = [Text.UTF8Encoding]::new($false)
  $lines = @()
  if (Test-Path $envFile) { $lines = @([IO.File]::ReadAllLines($envFile, $utf8)) }
  $found = $false
  $out = foreach ($line in $lines) {
    if ($line -match "^\s*$Key\s*=") { $found = $true; "$Key=$Value" } else { $line }
  }
  if (-not $found) { $out = @($out) + "$Key=$Value" }
  [IO.File]::WriteAllLines($envFile, [string[]]$out, $utf8)
}
$portPart = if ($Port -eq 443) { '' } else { ":$Port" }
$settings = [ordered]@{
  NODE_ENV = 'production'
  HOST = '0.0.0.0'
  PORT = "$Port"
  APPS_ROOT = $Repo
  HTTPS_PFX_FILE = $pfx
  HTTPS_PFX_PASSPHRASE_FILE = $pass
  PRIVACY_REGISTER_FILE = (Join-Path $Repo 'backups\privacy-erasures.jsonl')
  # Warnings and errors only: the log grows slowly between restarts (the audit trail is in the
  # database).
  LOG_LEVEL = 'warn'
  # The monitor checks the hub over HTTPS on its own name (on the certificate).
  HUB_URL = "https://localhost$portPart"
  # The folder of pg_dump, pg_restore and psql, for the backups (SYSTEM's PATH lacks it).
  PG_BIN = "$pgBin"
  # The data folder, where pnpm hub:diagnose finds the logs and writes its bundles.
  HUB_DATA_DIR = $DataDir
}
Step "settings in .env: $($settings.Keys -join ', ') (other lines kept); NODE_EXTRA_CA_CERTS for the hub's programs" {
  foreach ($k in $settings.Keys) { Set-EnvValue $k $settings[$k] }
  [Environment]::SetEnvironmentVariable('NODE_EXTRA_CA_CERTS', $rootPem, 'Machine')
}

Step 'back up the database first, if it exists (pre-upgrade-<db>_<time>.dump, kept 30 days)' {
  Push-Location $Repo
  try {
    Invoke-Checked 'The backup' { node --env-file-if-exists=.env scripts\backup\backup.mjs --label pre-upgrade --if-exists }
  } finally { Pop-Location }
}

# From here to the end: if anything fails after the schedules were paused, the finally below
# resumes them and starts the hub again, so backups and the monitor do not stay off silently.
$paused = $false
$installed = $false
try {
Step 'stop the hub and the print service if they run (a re-install), pause the schedules' {
  $script:paused = $true
  Stop-HubServices $Repo -DataDir $DataDir -PauseSchedules
}

Step 'pnpm install --frozen-lockfile; pnpm build; the printer helper' {
  Push-Location $Repo
  try {
    Invoke-Checked 'pnpm install' { pnpm install --frozen-lockfile }
    Invoke-Checked 'pnpm build' { pnpm build }
    Invoke-Checked 'printer helper build' { node services\hardware\scripts\build-native.mjs }
  } finally { Pop-Location }
}

Step 'pnpm db:migrate' {
  Push-Location $Repo
  try { Invoke-Checked 'migration' { pnpm db:migrate } } finally { Pop-Location }
}

Step 'never sleep or hibernate on mains power' {
  Invoke-Checked 'powercfg standby' { powercfg /change standby-timeout-ac 0 }
  Invoke-Checked 'powercfg hibernate' { powercfg /change hibernate-timeout-ac 0 }
}

$runner = Join-Path $Repo 'scripts\hub\run-service.ps1'
function Register-StartupTask([string]$Name, [string]$Folder, [string]$Script, [string]$Log) {
  Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
  $nodePath = (Get-Command node).Source
  $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" -Folder `"$Folder`" -Script $Script -Log `"$Log`" -Node `"$nodePath`""
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $Folder
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -Priority 4 `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings `
    -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
}
Step 'tasks CassidysPOS Hub and CassidysPOS Printing: at boot, as SYSTEM, restarted 10 s after any stop' {
  Register-StartupTask 'CassidysPOS Hub' (Join-Path $Repo 'apps\api') 'src\server.ts' (Join-Path $logDir 'hub.log')
  Register-StartupTask 'CassidysPOS Printing' (Join-Path $Repo 'services\hardware') 'src\main.ts' (Join-Path $logDir 'printing.log')
}

Step "firewall: TCP $Port from the local subnet only, on Private and Domain networks" {
  Get-NetFirewallRule -DisplayName 'CassidysPOS Hub' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName 'CassidysPOS Hub' -Direction Inbound -Protocol TCP -LocalPort $Port `
    -RemoteAddress LocalSubnet -Profile Private, Domain -Action Allow | Out-Null
}

Step 'backups and the monitor: scripts\backup\install-schedule.ps1' {
  & (Join-Path $Repo 'scripts\backup\install-schedule.ps1') -Repo $Repo -DataDir $DataDir
}

Step 'start the hub and the print service (they keep restarting until the shop is set up)' {
  Start-ScheduledTask -TaskName 'CassidysPOS Hub'
  Start-ScheduledTask -TaskName 'CassidysPOS Printing'
}
$installed = $true
} finally {
  if ($paused -and -not $installed) {
    Say 'fail  the install stopped part way: resuming the schedules and starting the hub again'
    foreach ($t in $PausedTasks) { Enable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null }
    Say "resume $($PausedTasks -join ', ')"
    Remove-Item -Path (Join-Path $DataDir 'logs\*.hold') -Force -ErrorAction SilentlyContinue
    foreach ($t in @('CassidysPOS Hub', 'CassidysPOS Printing')) {
      # A first install has no tasks yet; a half-built release may not start: say so, go on.
      try { Start-ScheduledTask -TaskName $t -ErrorAction Stop; Say "start $t" }
      catch { Say "note  could not start ${t}: $($_.Exception.Message)" }
    }
  }
}

Say ''
Say 'Then, once (PowerShell, in the release folder):'
Say '  pnpm hub:setup location --name "Cassidy''s Pizza" --timezone America/Los_Angeles --cutoff 04:00'
Say '  pnpm hub:setup owner --name "<owner name>"'
Say '  pnpm hub:setup printers --file printers.json'
Say 'Restart the PC once, then check https://localhost/v1/health answers and the tasks are running.'
Say "Terminals open https://$($HubNames[0])$portPart/pos/ once the root is installed on them."
if (-not $Apply) { Say ''; Say 'Dry run only: nothing was changed. Run again with -Apply on the shop hub.' }
