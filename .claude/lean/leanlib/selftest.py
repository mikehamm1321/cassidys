"""lean selftest: check lean on this machine in one command and print a short report to paste back."""
import os
import platform
import shutil
import sqlite3
import subprocess
import sys

from . import local
from .common import HOME, SCRIPTS, SKILL, STATE, TOOLS, repos, roots


def run(args) -> int:
    rows, bad = [], 0

    def check(name, ok, detail="", warn=False):
        nonlocal bad
        status = "ok  " if ok else ("warn" if warn else "FAIL")
        bad += 0 if ok or warn else 1
        rows.append(f"{status} {name}{': ' + detail if detail else ''}")

    check("python", sys.version_info >= (3, 10), f"{platform.python_version()} on {platform.system()} {platform.release()}")
    check("console encoding", True, f"{sys.stdout.encoding}, {os.environ.get('PYTHONIOENCODING', 'default')}")
    check("git", bool(shutil.which("git")), shutil.which("git") or "not on PATH")
    check("ripgrep", bool(shutil.which("rg")), shutil.which("rg") or "not on PATH (optional)", warn=True)
    try:
        sqlite3.connect(":memory:").execute("create virtual table t using fts5(a)")
        check("sqlite fts5", True, sqlite3.sqlite_version)
    except sqlite3.OperationalError as e:
        check("sqlite fts5", False, str(e))
    rs = repos()
    check("roots", bool(rs), f"{len(rs)} repos under {', '.join(map(str, roots()))}")
    check("config", (STATE / "config.json").exists(), str(STATE / "config.json"), warn=True)
    tr = list((HOME / ".claude" / "projects").rglob("*.jsonl"))
    check("transcripts", bool(tr), f"{len(tr)} files in {HOME / '.claude' / 'projects'}", warn=True)
    ver = (SKILL / "VERSION").read_text(encoding="utf-8").strip() if (SKILL / "VERSION").exists() else "dev"
    check("lean", True, f"version {ver} at {SKILL} (state in {STATE})")
    check("search index", (STATE / "index.db").exists(), "" if (STATE / "index.db").exists() else "not built here: lean index", warn=True)
    try:
        local.check_model(local.MODEL)
        check("ollama", True, f"{local.MODEL} installed and local")
    except local.LocalError as e:
        check("ollama (optional)", False, str(e), warn=True)
    tests = TOOLS / "tests" if TOOLS else None
    if args.quick or not (tests and tests.is_dir()):
        check("unit tests", True, "skipped (" + ("--quick" if args.quick else "tests ship with the repo copy only") + ")")
    else:
        t = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", str(tests)], capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=600)
        last = [x for x in t.stderr.splitlines() if x.startswith(("Ran ", "OK", "FAILED"))]
        check("unit tests", t.returncode == 0, " ".join(last))
        if t.returncode:
            rows += [f"     {x}" for x in t.stderr.splitlines() if x.startswith(("FAIL:", "ERROR:"))][:6]
    from . import store
    from .common import find_repo
    here = find_repo(None)
    settings = here / ".claude" / "settings.json"
    wired = settings.exists() and 'lean.py\\" hook ' in settings.read_text(encoding="utf-8", errors="replace")
    check("hooks in this repo", wired, str(settings) if wired else f"not wired in {here.name}: python claude-home/tools/rollout.py {here}", warn=True)
    check("bash for wrapped commands", bool(shutil.which("bash")), shutil.which("bash") or "not on PATH: output filtering needs Git Bash", warn=True)
    if (here / ".git").exists() and store.has_origin(here):
        ok = store.fetch(here)
        check("shared checkpoints", ok, f"origin/{store.REF}" if ok else f"origin/{store.REF} not fetched (none yet, or offline)", warn=True)
    if rs:
        b = subprocess.run([sys.executable, str(SCRIPTS / "lean.py"), "brief", str(rs[0])], capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        check("brief", b.returncode == 0 and b.stdout.startswith("#"), f"{rs[0].name}, {len(b.stdout.splitlines())} lines")
    print("lean selftest (paste this back):")
    print("\n".join(rows))
    print("RESULT:", "all required checks passed" if not bad else f"{bad} required checks failed")
    return 1 if bad else 0


