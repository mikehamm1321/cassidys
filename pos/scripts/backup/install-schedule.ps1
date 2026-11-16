# M10-T04: register the hub's backup schedule in Windows Task Scheduler. Run once, as an
# administrator, ON THE SHOP HUB (part of the M10-T03 installer). It changes Windows
# settings, so it is never run from a development PC or by an agent.
#
#   powershell -ExecutionPolicy Bypass -File scripts\backup\install-schedule.ps1 `
#     -Repo C:\CassidysPOS [-DataDir C:\CassidysHub] [-OffsiteDir E:\offsite -KeyFile C:\CassidysPOS\secrets\backup.key]
#
# Tasks (all run as SYSTEM, with the hub's .env for DATABASE_URL and PG_BIN, the PostgreSQL
# bin folder the installer found: SYSTEM's PATH does not have it. An off-site folder must be
# a local or UNC path, not a mapped drive letter, which SYSTEM cannot see):
#   CassidysPOS Backup        every 5 minutes        pg_dump; keep all for 48 h, one an hour to 7 days,
#                                                    one a day to 30 days (retention.mjs)
#   CassidysPOS Backup check  every 5 minutes (+2)   exit 1 when backups stopped or a dump is damaged
#   CassidysPOS Restore drill nightly 03:30          restore the newest dump to a scratch DB, check, time
#   CassidysPOS Offsite copy  nightly 03:45          seal the newest dump (AES-256-GCM) into -OffsiteDir
#   CassidysPOS Monitor       every minute           hub, database, queue, kitchen, disk, backups,
#                                                    restore drill -> alerts (M10-T07)
#   CassidysPOS Logs          every hour (:17)       releases.log over 20 MB rotates (10 kept);
#                                                    alerts.jsonl and drill-log.jsonl keep 5,000 lines
# hub.log and printing.log rotate as they are written (scripts\hub\run-logged.mjs), not here.
# The off-site copy is installed only when -OffsiteDir and -KeyFile are given: the
# destination is the owner's choice (Q-19, H-SPEND).
param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [string]$DataDir = 'C:\CassidysHub',
  [string]$OffsiteDir,
  [string]$KeyFile
)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node).Source
$backups = Join-Path $Repo 'backups'
if (-not (Test-Path $backups)) { New-Item -ItemType Directory -Path $backups | Out-Null }

# Plain dumps and the key are readable by SYSTEM and Administrators only.
function Restrict([string]$Path) {
  icacls $Path /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' | Out-Null
}
Restrict $backups

function Register-HubTask([string]$Name, [string]$Arguments, $Trigger, [string]$Folder = $Repo) {
  $action = New-ScheduledTaskAction -Execute "`"$node`"" -Argument $Arguments -WorkingDirectory $Folder
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
  Register-ScheduledTask -TaskName $Name -Action $action -Trigger $Trigger -Settings $settings `
    -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
  Write-Host "registered: $Name"
}

$start = Get-Date
$every5 = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes 5)
$every5Later = New-ScheduledTaskTrigger -Once -At $start.AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 5)
$env = '--env-file-if-exists=.env'
Register-HubTask 'CassidysPOS Backup' "$env scripts\backup\backup.mjs" $every5
Register-HubTask 'CassidysPOS Backup check' "$env scripts\backup\status.mjs" $every5Later
Register-HubTask 'CassidysPOS Restore drill' "$env scripts\backup\drill.mjs" (New-ScheduledTaskTrigger -Daily -At '03:30')
# M10-T07: the monitor runs outside the hub process, so it can say when the hub stops. It
# watches backups\ too (NODE_ENV=production); the phone channel is MONITOR_NTFY_URL in the
# hub's .env (Q-48).
$every1 = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes 1)
Register-HubTask 'CassidysPOS Monitor' "--env-file-if-exists=..\..\.env --import tsx src\monitor-main.ts" $every1 (Join-Path $Repo 'services\worker')
# Its own task, so a log problem can never hold up a backup. The short programs that write these
# logs open, append and close them, so a rename between their writes works (logs.mjs).
$hourly = New-ScheduledTaskTrigger -Once -At $start.Date.AddHours($start.Hour).AddMinutes(17) -RepetitionInterval (New-TimeSpan -Hours 1)
$releasesLog = Join-Path $DataDir 'releases.log'
Register-HubTask 'CassidysPOS Logs' "scripts\hub\rotate-logs.mjs --rotate `"$releasesLog`" --trim logs\alerts.jsonl --trim backups\drill-log.jsonl" $hourly

if ($OffsiteDir -and $KeyFile) {
  if (-not (Test-Path $KeyFile)) { throw "Key file $KeyFile not found: create it with seal.mjs --new-key first" }
  Restrict $KeyFile
  if (-not (Test-Path $OffsiteDir)) { New-Item -ItemType Directory -Path $OffsiteDir | Out-Null }
  Register-HubTask 'CassidysPOS Offsite copy' "$env scripts\backup\offsite.mjs --to `"$OffsiteDir`" --key `"$KeyFile`"" (New-ScheduledTaskTrigger -Daily -At '03:45')
} else {
  Write-Host 'Off-site copy NOT installed: pass -OffsiteDir and -KeyFile once the owner picks a destination (Q-19).'
}
Write-Host 'Done. Check Task Scheduler > CassidysPOS tasks; the drill log is backups\drill-log.jsonl.'
