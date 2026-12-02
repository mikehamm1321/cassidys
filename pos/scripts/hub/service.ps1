# Stop or start the hub's programs by hand, the way an upgrade does (release.ps1): before a
# database restore (docs/runbooks/disaster-recovery.md) or any planned stop. As an
# administrator, ON THE SHOP HUB, in the release folder.
#
#   powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Stop
#   powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start
#
# -Stop asks the hub to stop cleanly (30 s, then by force), stops the print service, makes sure
# the hub's port is free, and pauses the backup, backup check, monitor and log schedules (a
# backup of a half-restored database must never become the newest).
# -Start starts both programs, turns those schedules back on and waits up to 90 s for the hub
# to answer "ok"; exit 1 if it does not.
param(
  [switch]$Stop,
  [switch]$Start,
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$DataDir = 'C:\CassidysHub'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release.ps1')

if ($Stop -eq $Start) { throw 'Say -Stop or -Start (one of them).' }
if ($Stop) {
  Stop-HubServices $Repo -DataDir $DataDir -PauseSchedules
  Write-ReleaseLog $DataDir 'hub stopped by hand (service.ps1 -Stop)'
  Say 'Stopped: the hub and the print service; paused: backups, the backup check, the monitor and the logs task.'
  Say 'Start everything again with: powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start'
  return
}
Start-HubServices -DataDir $DataDir -ResumeSchedules
Write-ReleaseLog $DataDir 'hub started by hand (service.ps1 -Start)'
if (-not (Wait-HubHealthy $Repo)) {
  Say 'The hub did not answer "ok". Look at the end of C:\CassidysHub\logs\hub.log, or restart the PC once.'
  exit 1
}
Say 'The hub is running.'
