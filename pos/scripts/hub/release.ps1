# M10-T03c/d: shared steps for install.ps1, upgrade.ps1 and rollback.ps1 (dot-sourced). The release
# folder is a git checkout; a release is a git tag or commit. Migrations only add (packages/database
# test migrations-additive), so the previous release's code runs on the newer database: a rollback
# switches code, never data.

function Say([string]$Text) { Write-Host $Text }

# Native programs (node, pnpm, git) may write warnings to stderr; Windows PowerShell 5.1 turns
# redirected stderr into errors under 'Stop'. Their exit code decides, not their stderr.
function Invoke-Checked([string]$What, [scriptblock]$Do) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Do } finally { $ErrorActionPreference = $previous }
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE)" }
}

function Get-CurrentRelease([string]$Repo) {
  (git -C $Repo rev-parse HEAD).Trim()
}

function Assert-CleanCheckout([string]$Repo) {
  $changes = git -C $Repo status --porcelain --untracked-files=no
  if ($LASTEXITCODE -ne 0) { throw "$Repo is not a git checkout" }
  if ($changes) { throw "The release folder has local changes; nothing was switched:`n$changes" }
}

function Resolve-Release([string]$Repo, [string]$Ref) {
  $sha = git -C $Repo rev-parse --verify --quiet "$Ref^{commit}"
  if ($LASTEXITCODE -ne 0 -or -not $sha) { throw "No release $Ref in $Repo (git fetch --tags first)" }
  $sha.Trim()
}

$HubTasks = @('CassidysPOS Hub', 'CassidysPOS Printing')
# Paused during an upgrade: they run code from the release folder (locked files during the
# install) and would alert about the planned stop. The backup is taken just before.
$PausedTasks = @('CassidysPOS Monitor', 'CassidysPOS Backup', 'CassidysPOS Backup check', 'CassidysPOS Logs')
# The hub program's command line (the node.exe under run-service.ps1 and run-logged.mjs).
$HubProgram = '--import tsx src\\server\.ts'

function Get-HubPort([string]$Repo) {
  $port = Get-EnvValue $Repo 'PORT'
  if ($port) { [int]$port } else { 4000 }
}

# Ask the hub to stop cleanly (it finishes what it is doing and closes the database): hold its
# run-service wrapper from starting it again, make the stop file run-service gave it
# (HUB_STOP_FILE = <DataDir>\logs\hub.stop), and wait up to $Seconds for every hub program to
# exit. Returns 'graceful', 'forced' (still running: the caller force-kills it) or 'not
# running'. It never kills anything itself. -Match is for tests (a stand-in program).
function Stop-HubGracefully([string]$DataDir, [int]$Seconds = 30, [string]$Match = $HubProgram) {
  # @(...) around each call: one matching process comes back as a single object, whose
  # .Count is empty in Windows PowerShell, and the wait would be skipped (found by the test).
  $find = { @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match $Match }) }
  if (@(& $find).Count -eq 0) { return 'not running' }
  $logDir = Join-Path $DataDir 'logs'
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
  $stop = Join-Path $logDir 'hub.stop'
  Set-Content -Path (Join-Path $logDir 'hub.hold') -Value "$((Get-Date).ToString('s')) held by release.ps1"
  Set-Content -Path $stop -Value "$((Get-Date).ToString('s')) stop requested by release.ps1"
  $started = Get-Date
  $until = $started.AddSeconds($Seconds)
  while (@(& $find).Count -gt 0) {
    if ((Get-Date) -gt $until) {
      # Not taken: it must not stop the next hub the moment it starts.
      Remove-Item -LiteralPath $stop -Force -ErrorAction SilentlyContinue
      return 'forced'
    }
    Start-Sleep -Milliseconds 500
  }
  Remove-Item -LiteralPath $stop -Force -ErrorAction SilentlyContinue
  return 'graceful'
}

# Stop the hub programs for real: first a clean stop (above, up to 30 s), then the task, then
# each run-service wrapper with its whole process tree, then any hub program left, then the
# port must be free. A healthy answer after the restart can then only come from the new
# release (review finding). Which of clean or forced happened goes in releases.log.
function Stop-HubServices([string]$Repo, [string]$DataDir = 'C:\CassidysHub', [switch]$NoServices, [switch]$PauseSchedules) {
  if ($NoServices) { Say 'skip  stopping services (-NoServices)'; return }
  $how = Stop-HubGracefully $DataDir
  switch ($how) {
    'graceful' { Say 'stop  the hub stopped cleanly' }
    'forced' { Say 'stop  the hub did not stop within 30 s: stopping it by force' }
    default { Say 'stop  the hub was not running' }
  }
  Write-ReleaseLog $DataDir "hub stop: $how"
  foreach ($t in $HubTasks) { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue; Say "stop  $t" }
  if ($PauseSchedules) {
    foreach ($t in $PausedTasks) { Disable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null }
    Say "pause $($PausedTasks -join ', ')"
  }
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -match 'run-service\.ps1' } |
    ForEach-Object { taskkill /PID $_.ProcessId /T /F 2>&1 | Out-Null }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match '--import tsx src\\(server|main)\.ts' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $port = Get-HubPort $Repo
  $until = (Get-Date).AddSeconds(30)
  while (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
    if ((Get-Date) -gt $until) { throw "Port $port is still in use after stopping the hub; nothing was switched" }
    Start-Sleep -Seconds 1
  }
}

function Start-HubServices([string]$DataDir = 'C:\CassidysHub', [switch]$NoServices, [switch]$ResumeSchedules) {
  if ($NoServices) { Say 'skip  starting services (-NoServices)'; return }
  # Lift the hold from Stop-HubGracefully (run-service clears it at its start too).
  Remove-Item -Path (Join-Path $DataDir 'logs\*.hold') -Force -ErrorAction SilentlyContinue
  foreach ($t in $HubTasks) { Start-ScheduledTask -TaskName $t; Say "start $t" }
  if ($ResumeSchedules) {
    foreach ($t in $PausedTasks) { Enable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null }
    Say "resume $($PausedTasks -join ', ')"
  }
}

# Switch the code to a release and build it; migrate only when asked (upgrade, never rollback).
function Switch-Release([string]$Repo, [string]$Sha, [switch]$Migrate) {
  Push-Location $Repo
  try {
    Invoke-Checked 'git checkout' { git checkout --quiet --detach $Sha }
    Invoke-Checked 'pnpm install' { pnpm install --frozen-lockfile }
    Invoke-Checked 'pnpm build' { pnpm build }
    Invoke-Checked 'printer helper' { node services\hardware\scripts\build-native.mjs }
    if ($Migrate) { Invoke-Checked 'pnpm db:migrate' { pnpm db:migrate } }
  } finally { Pop-Location }
}

function Get-EnvValue([string]$Repo, [string]$Key) {
  $file = Join-Path $Repo '.env'
  if (-not (Test-Path $file)) { return $null }
  foreach ($line in [IO.File]::ReadAllLines($file, [Text.UTF8Encoding]::new($false))) {
    if ($line -match "^\s*$Key\s*=\s*(.*)$") { return $Matches[1].Trim() }
  }
  return $null
}

# The hub answers its health check within the wait (its own certificate: --insecure, localhost).
function Wait-HubHealthy([string]$Repo, [int]$Seconds = 90, [switch]$NoServices) {
  if ($NoServices) { Say 'skip  health check (-NoServices)'; return $true }
  $port = Get-HubPort $Repo
  $scheme = if (Get-EnvValue $Repo 'HTTPS_PFX_FILE') { 'https' } else { 'http' }
  $url = "${scheme}://localhost:$port/v1/health"
  $until = (Get-Date).AddSeconds($Seconds)
  $last = ''
  while ((Get-Date) -lt $until) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    # Only "ok" counts: a hub whose database is down answers 503 with "degraded".
    try { $body = curl.exe --silent --insecure --max-time 5 $url } finally { $ErrorActionPreference = $previous }
    if ($LASTEXITCODE -eq 0 -and $body -match '"status"\s*:\s*"ok"') { Say "ok    $url answers"; return $true }
    if ($body) { $last = [string]($body -join ' ') }
    Start-Sleep -Seconds 3
  }
  Say "fail  $url did not answer ok in $Seconds s"
  if ($last) { Say "      its last answer: $($last.Substring(0, [Math]::Min(500, $last.Length)))" }
  else { Say '      it gave no answer at all (not started, or not listening on that port)' }
  return $false
}

function Write-ReleaseLog([string]$DataDir, [string]$Line) {
  if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir | Out-Null }
  Add-Content -Path (Join-Path $DataDir 'releases.log') -Value "$((Get-Date).ToString('s')) $Line"
}

# The release the last *completed* upgrade came from (a failed one changed nothing).
function Get-LastRelease([string]$DataDir) {
  $log = Join-Path $DataDir 'releases.log'
  if (-not (Test-Path $log)) { return $null }
  $last = Get-Content $log | Where-Object { $_ -match ' upgrade from (\w+) to (\w+) done' } | Select-Object -Last 1
  if ($last -match ' upgrade from (\w+) to (\w+) done') { return [pscustomobject]@{ From = $Matches[1]; To = $Matches[2] } }
  return $null
}
