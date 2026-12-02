# M10-T03c: keeps one hub program running (the scheduled tasks "CassidysPOS Hub" and
# "CassidysPOS Printing" start this at boot). Runs Node in the program's folder with the hub's
# .env and starts it again 10 s after it stops for any reason: the database not up yet at boot,
# the shop not set up yet, a crash. Nothing inside the loop can end it: an error is written to
# the log and the loop goes on (the task's own restart is the backstop).
#
# The program's output goes through scripts\hub\run-logged.mjs, which writes the log itself and
# rotates it at 20 MB while the program runs, keeping 10 older files (logs.mjs says why the
# writer must do it on Windows).
#
# Graceful stop (release.ps1): the program gets HUB_STOP_FILE=<log folder>\<name>.stop. The hub
# checks for that file once a second and, when it appears, deletes it and shuts down cleanly.
# While <name>.hold exists (release.ps1 makes it before the stop) this wrapper does not start
# the program again; a hold older than 30 minutes is ignored, so a forgotten one cannot keep
# the hub down. Both files are cleared when this wrapper starts.
#
# -Once runs a single time and returns its exit code (tests: `-Script --version`).
param(
  [Parameter(Mandatory = $true)][string]$Folder,
  [Parameter(Mandatory = $true)][string]$Script,
  [Parameter(Mandatory = $true)][string]$Log,
  [string]$Node = (Get-Command node).Source,
  [int]$RestartSeconds = 10,
  [switch]$Once
)

$StopFile = [IO.Path]::ChangeExtension($Log, '.stop')
$HoldFile = [IO.Path]::ChangeExtension($Log, '.hold')
$Writer = Join-Path $PSScriptRoot 'run-logged.mjs'
# The task started this wrapper: the program is meant to run.
Remove-Item -LiteralPath $HoldFile, $StopFile -Force -ErrorAction SilentlyContinue

function Start-Program {
  # A stop request left from before this start would stop the new program at once.
  Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
  $env:HUB_STOP_FILE = $StopFile
  # One command line, each path in quotes (node.exe under "Program Files"); Node splits it.
  $arguments = "`"$Writer`" --log `"$Log`" -- `"$Node`" --env-file-if-exists=..\..\.env --import tsx $Script"
  $p = Start-Process -FilePath $Node -ArgumentList $arguments -WorkingDirectory $Folder `
    -NoNewWindow -Wait -PassThru
  return $p.ExitCode
}

function Wait-WhileHeld {
  $until = (Get-Date).AddMinutes(30)
  while ((Test-Path -LiteralPath $HoldFile) -and (Get-Date) -lt $until) {
    if ((Get-Item -LiteralPath $HoldFile).LastWriteTime -lt (Get-Date).AddMinutes(-30)) { break }
    Start-Sleep -Seconds 2
  }
}

if ($Once) { exit (Start-Program) }
while ($true) {
  try {
    $code = Start-Program
    $note = "exited with $code"
  } catch {
    $note = "could not start: $($_.Exception.Message)"
  }
  $held = Test-Path -LiteralPath $HoldFile
  try {
    $next = if ($held) { 'held for an upgrade: not starting again until the hold is lifted' } else { "starting again in $RestartSeconds s" }
    Add-Content -Path $Log -Value "$((Get-Date).ToString('s')) run-service: $note; $next" -ErrorAction Stop
  } catch { }
  if ($held) { Wait-WhileHeld }
  Start-Sleep -Seconds $RestartSeconds
}
