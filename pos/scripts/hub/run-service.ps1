# M10-T03c: keeps one hub program running (the scheduled tasks "CassidysPOS Hub" and
# "CassidysPOS Printing" start this at boot). Runs Node in the program's folder with the hub's
# .env, appends its output to the log, and starts it again 10 s after it stops for any reason:
# the database not up yet at boot, the shop not set up yet, a crash. A log over 20 MB moves to
# <log>.1 (one old file kept) before a start. Nothing inside the loop can end it: an error is
# written to the log and the loop goes on (the task's own restart is the backstop).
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

function Start-Program {
  if ((Test-Path $Log) -and (Get-Item $Log).Length -gt 20MB) {
    # A file still held open (a leftover program) is kept and grows until the next start.
    Move-Item -Force $Log "$Log.1" -ErrorAction SilentlyContinue
  }
  # One outer pair of quotes: cmd.exe /c strips the first and last quote of its command line,
  # so the quoted paths inside survive (a node.exe under "Program Files" needs them).
  $line = "`"`"$Node`" --env-file-if-exists=..\..\.env --import tsx $Script >> `"$Log`" 2>&1`""
  $p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d', '/c', $line -WorkingDirectory $Folder `
    -NoNewWindow -Wait -PassThru
  return $p.ExitCode
}

if ($Once) { exit (Start-Program) }
while ($true) {
  try {
    $code = Start-Program
    $note = "exited with $code"
  } catch {
    $note = "could not start: $($_.Exception.Message)"
  }
  try {
    Add-Content -Path $Log -Value "$((Get-Date).ToString('s')) run-service: $note; starting again in $RestartSeconds s" -ErrorAction Stop
  } catch { }
  Start-Sleep -Seconds $RestartSeconds
}
