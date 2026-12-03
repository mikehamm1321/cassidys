"""lean run: run a command, keep the full output on disk, print a short summary.

A passing test suite can print thousands of lines; Claude needs one: it passed. A failing one needs the
failing lines, not the other 9,000. The log stays in ~/.lean/logs/<folder>/ for the rare case the summary is not enough.
"""
import os
import re
import shutil
import signal as _signal
import subprocess
import sys
import time
from pathlib import Path

from .common import STATE

SIGNAL = re.compile(
    r"(\berror\b|\berr!|\bfail(ed|ure|ing)?\b|\bFAIL\b|✗|✖|×|\bnot ok\b|Traceback|AssertionError|\bassert\b|"
    r"\bpanic\b|\bexception\b|\bTS\d{4}\b|\bE\d{3,4}\b|warning TS|cannot find|undefined is not|segmentation fault|"
    r"\btimed? ?out\b)", re.I)
NOT_SIGNAL = re.compile(r"(\b0 (failed|errors?|failures)\b|\bfail(ed)?: 0\b|errors?: 0\b|no errors|without errors)", re.I)
SUMMARY = re.compile(r"(\b\d+ (passed|failed|tests?|suites?|errors?|warnings?|skipped|pending)\b|\bTests?:|\bpass \d+|\bfail \d+|"
                     r"\bok \d+|duration|Ran \d+ tests?|compiled|built in)", re.I)
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def normalize(line: str) -> str:
    """Collapse numbers, hex and quoted values so repeats of one error group together."""
    s = re.sub(r"0x[0-9a-f]+", "#", line, flags=re.I)
    s = re.sub(r"\d+", "#", s)
    s = re.sub(r"(['\"]).*?\1", "'…'", s)
    return s.strip()[:200]


def digest(lines: list, max_signal: int = 12) -> tuple:
    groups, order = {}, []
    for i, raw in enumerate(lines):
        line = raw.rstrip()
        if not line or not SIGNAL.search(line) or NOT_SIGNAL.search(line):
            continue
        key = normalize(line)
        if key not in groups:
            groups[key] = [line.strip()[:220], 0, i + 1]
            order.append(key)
        groups[key][1] += 1
    signal = [groups[k] for k in order][:max_signal]
    summary = [ln.strip()[:200] for ln in lines if SUMMARY.search(ln) and not SIGNAL.search(ln)][-4:]
    return signal, summary, len(order)


def resolve(cmd: list) -> list:
    exe = shutil.which(cmd[0])
    # A resolved .cmd/.bat path (npm, pnpm) is started directly: Windows runs batch files through cmd itself,
    # with list2cmdline quoting, so paths and arguments with spaces survive (wrapping in "cmd /c" broke them).
    return [exe or cmd[0], *cmd[1:]]


def kill_tree(p: subprocess.Popen) -> None:
    """Stop the command and everything it started; a surviving grandchild would hold the pipe open forever."""
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True, timeout=30)
        else:
            os.killpg(p.pid, _signal.SIGKILL)
    except (OSError, subprocess.TimeoutExpired):
        p.kill()


def execute(argv, shell: bool, timeout: float) -> tuple:
    """Run to completion or timeout; returns (output bytes, exit code)."""
    kw = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    p = subprocess.Popen(argv, shell=shell, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **kw)
    try:
        out, _ = p.communicate(timeout=timeout)
        return out, p.returncode
    except subprocess.TimeoutExpired:
        kill_tree(p)
        try:
            out, _ = p.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            out = b""
        return (out or b"") + b"\n[lean] timed out", 124


def run(args) -> int:
    cmd = list(args.cmd)
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        print("lean run: give a command after --")
        return 2
    logdir = Path(args.logdir) if args.logdir else STATE / "logs" / Path.cwd().name  # outside the repo: git status stays clean
    logdir.mkdir(parents=True, exist_ok=True)
    name = re.sub(r"[^A-Za-z0-9_.-]+", "-", args.name or Path(cmd[0]).stem + "-" + "-".join(cmd[1:3]))[:60].strip("-")
    log = logdir / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}.log"
    t0 = time.time()
    try:
        # --shell expects the whole shell line as one quoted argument: lean run --shell -- "npm test && npm run lint"
        raw, code = execute(" ".join(cmd) if args.shell else resolve(cmd), args.shell, args.timeout)
        out = raw.decode("utf-8", errors="replace")
    except OSError as e:
        out, code = f"[lean] could not start: {e}", 127
    # Windows children print \r\n and write_text turns each \n into \r\n again (\r\r\n = two lines in the log)
    out = ANSI.sub("", out).replace("\r\n", "\n")
    log.write_text(out, encoding="utf-8")
    lines = out.splitlines()
    secs = time.time() - t0
    signal, _, _ = digest(lines, max_signal=max(3, args.lines - 6))
    status = "PASS" if code == 0 else f"FAIL (exit {code})"
    shown = ' '.join(cmd).replace('\n', ' ')[:80]
    header = f"{status}  {shown}  {secs:.1f}s  {len(lines)} lines  log: {log}"
    from .filters import test_view
    print(test_view(out, code, header))
    if code == 0 and args.verbose and signal:
        for text, n, at in signal:
            print(f"  L{at}{' x' + str(n) if n > 1 else ''}: {text}")
    if code != 0 and args.explain:
        from . import local
        excerpt = "\n".join(t for t, _, _ in signal) + "\n---\n" + "\n".join(lines[-40:])
        guess = local.ask("In at most 5 short bullets: what most likely failed and the first thing to check. "
                          "Quote the exact error line. Say 'unclear' if the log does not show it.",
                          excerpt[-12000:], effort="low", max_tokens=1500, quiet=True)
        if guess:
            print("  local model guess (unchecked):")
            for g in guess.strip().splitlines()[:6]:
                print(f"    {g[:200]}")
    sys.stdout.flush()
    return code
