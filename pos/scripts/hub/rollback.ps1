# M10-T03d: put the hub back on the previous release (the code only). hub-install.md.
#
#   powershell -ExecutionPolicy Bypass -File scripts\hub\rollback.ps1            # plan only
#   powershell -ExecutionPolicy Bypass -File scripts\hub\rollback.ps1 -Apply     # roll back
#
# Without -To it goes back to the release the last completed upgrade came from (releases.log).
# The database is not touched: migrations only add, so the previous code runs on it and nothing
# taken since the upgrade is lost. Restoring a backup instead is a separate, destructive step the
# owner decides (backup-restore.md). The services always start again, whatever happens.
# -NoServices: a rehearsal on a copy.
param(
  [string]$To,
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$DataDir = 'C:\CassidysHub',
  [switch]$Apply,
  [switch]$NoServices
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release.ps1')

$current = Get-CurrentRelease $Repo
Assert-CleanCheckout $Repo
if (-not $To) {
  $last = Get-LastRelease $DataDir
  if ($null -eq $last) { throw "No completed upgrade in $DataDir\releases.log: say which release with -To" }
  $To = $last.From
}
$target = Resolve-Release $Repo $To
Say "Roll back $Repo from $current to $target (the database stays as it is)"
if ($current -eq $target) { Say 'Already on that release.'; return }
if (-not $Apply) {
  Say 'PLAN: stop the hub and the print service, pause the schedules; switch, install, build (no migration); start; check health.'
  Say 'Plan only: nothing was changed. Run again with -Apply on the hub.'
  return
}
$failure = $null
$ok = $false
try {
  Stop-HubServices $Repo -DataDir $DataDir -NoServices:$NoServices -PauseSchedules
  Switch-Release $Repo $target
} catch {
  $failure = $_.Exception.Message
} finally {
  Start-HubServices -DataDir $DataDir -NoServices:$NoServices -ResumeSchedules
  $ok = Wait-HubHealthy $Repo -NoServices:$NoServices
  $now = Get-CurrentRelease $Repo
  Write-ReleaseLog $DataDir "rollback from $current to $target $(if ($failure) { "FAILED ($failure)" } else { 'done' }); on $now (healthy: $ok)"
}
if ($failure) { throw "Rollback to $target failed: $failure. The hub runs $(Get-CurrentRelease $Repo) (healthy: $ok)." }
if (-not $ok) { throw "Rolled back to $target, but the hub does not answer: see $DataDir\logs\hub.log" }
Say "Done: the hub runs $target."
