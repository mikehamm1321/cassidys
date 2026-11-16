# M10-T03d: upgrade the hub to a release (a git tag or commit). docs/runbooks/hub-install.md.
#
#   powershell -ExecutionPolicy Bypass -File scripts\hub\upgrade.ps1 -To v1.2.0           # plan only
#   powershell -ExecutionPolicy Bypass -File scripts\hub\upgrade.ps1 -To v1.2.0 -Apply    # upgrade
#
# With -Apply, on the shop hub, outside busy hours (terminals queue orders meanwhile):
#   1. a backup of the database now (scripts\backup\backup.mjs --label pre-upgrade, kept 30
#      days), named in the release log;
#   2. the hub is asked to stop cleanly (30 s, then by force; releases.log says which), the
#      print service stops, the port must be free, and the monitor, backup and log schedules
#      pause;
#   3. the code switches to the release, installs, builds, and the database migrates (additive);
#   4. the services start and the hub must answer its health check within 90 s.
# If anything in 3 or 4 fails, the previous release's code is put back and started; the
# services and schedules always start again, whatever happens. The database keeps any migration
# that went through (the previous code works on it). Restoring the database itself is never
# automatic (backup-restore.md; destructive, the owner decides).
# -NoServices skips stopping, starting and the health check (a rehearsal on a copy).
param(
  [Parameter(Mandatory = $true)][string]$To,
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$DataDir = 'C:\CassidysHub',
  [switch]$Apply,
  [switch]$NoServices
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release.ps1')

$from = Get-CurrentRelease $Repo
Assert-CleanCheckout $Repo
$target = Resolve-Release $Repo $To
Say "Upgrade $Repo from $from to $target ($To)"
if ($from -eq $target) { Say 'Already on that release.'; return }
if (-not $Apply) {
  Say 'PLAN: back up the database; stop the hub and the print service, pause the schedules; switch, install, build, migrate; start; check health; on failure put the previous release back.'
  Say 'Plan only: nothing was changed. Run again with -Apply on the hub.'
  return
}

$backups = Join-Path $Repo 'backups'
Push-Location $Repo
# Named pre-upgrade-<db>_<time>.dump: the retention tiers keep it 30 days.
try { Invoke-Checked 'The backup' { node --env-file-if-exists=.env scripts\backup\backup.mjs --label pre-upgrade } } finally { Pop-Location }
$dump = Get-ChildItem -Path $backups -Filter 'pre-upgrade-*.dump' | Sort-Object LastWriteTime | Select-Object -Last 1
Say "ok    backup: $($dump.Name)"
Write-ReleaseLog $DataDir "upgrade from $from to $target started (backup $($dump.Name))"

Stop-HubServices $Repo -DataDir $DataDir -NoServices:$NoServices -PauseSchedules
$failure = $null
try {
  Switch-Release $Repo $target -Migrate
  Start-HubServices -DataDir $DataDir -NoServices:$NoServices
  if (-not (Wait-HubHealthy $Repo -NoServices:$NoServices)) { throw 'The new release did not come up healthy' }
} catch {
  $failure = $_.Exception.Message
}
if ($null -eq $failure) {
  # The hub tasks already run; the paused schedules come back.
  if (-not $NoServices) {
    foreach ($t in $PausedTasks) { Enable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null }
  }
  Write-ReleaseLog $DataDir "upgrade from $from to $target done"
  Say "Done: the hub runs $target. To go back: scripts\hub\rollback.ps1 -Apply"
  return
}

Say "fail  $failure"
Say "back  putting release $from back"
$back = $false
try {
  Stop-HubServices $Repo -DataDir $DataDir -NoServices:$NoServices
  Switch-Release $Repo $from
} catch {
  Say "fail  putting $from back: $($_.Exception.Message)"
} finally {
  # Whatever happened, the shop gets its hub and schedules back.
  Start-HubServices -DataDir $DataDir -NoServices:$NoServices -ResumeSchedules
  $back = Wait-HubHealthy $Repo -NoServices:$NoServices
  Write-ReleaseLog $DataDir "upgrade from $from to $target FAILED ($failure); back on $(Get-CurrentRelease $Repo) (healthy: $back)"
}
throw "Upgrade failed and was undone: the hub runs $(Get-CurrentRelease $Repo) (healthy: $back). $failure"
