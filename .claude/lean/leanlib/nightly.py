"""lean nightly: run the checks you listed, write one short status file, no model involved.

Jobs come only from "nightly" in ~/.lean/config.json; nothing is guessed from a repo:
  {"nightly": [{"name": "pos", "repo": "C:/Dev/cassidys-pos", "cmd": ["pnpm", "test"], "timeout": 1800}]}
Output: ~/.lean/NIGHTLY.md (read it in the morning; it says what broke since last night) and full logs
under ~/.lean/logs/nightly/<date>/. Commands that deploy, push, publish, migrate or send are refused.
"""
import json
import re
import time
from pathlib import Path

from . import runner
from .common import STATE, git

REFUSE = re.compile(r"\b(deploy|push|publish|release|migrate|db:reset|db:restore|seed|send|vercel|wrangler|supabase|stripe)\b", re.I)


def config_jobs() -> list:
    cfg = STATE / "config.json"
    if not cfg.exists():
        return []
    try:
        return json.loads(cfg.read_text(encoding="utf-8-sig")).get("nightly", [])
    except (OSError, ValueError):
        return []


def run_job(job: dict, logdir: Path) -> dict:
    cmd = job["cmd"] if isinstance(job["cmd"], list) else [job["cmd"]]
    shell = not isinstance(job["cmd"], list)
    res = {"name": job["name"], "cmd": " ".join(cmd)}
    if REFUSE.search(res["cmd"]):
        return {**res, "status": "REFUSED", "secs": 0, "problems": ["command looks like a deploy, push, migration or send"]}
    repo = Path(job["repo"])
    if not repo.is_dir():
        return {**res, "status": "SKIPPED", "secs": 0, "problems": [f"no folder {repo}"]}
    import os
    t0, here = time.time(), os.getcwd()
    try:
        os.chdir(repo)
        raw, code = runner.execute(" ".join(cmd) if shell else runner.resolve(cmd), shell, job.get("timeout", 1800))
    except OSError as e:
        raw, code = str(e).encode(), 127
    finally:
        os.chdir(here)
    out = runner.ANSI.sub("", raw.decode("utf-8", errors="replace")).replace("\r\n", "\n")  # no doubled lines on Windows
    log = logdir / f"{re.sub(r'[^A-Za-z0-9_.-]+', '-', job['name'])}.log"
    log.write_text(out, encoding="utf-8")
    signal, summary, _ = runner.digest(out.splitlines(), max_signal=3)
    return {**res, "status": "PASS" if code == 0 else f"FAIL {code}", "secs": round(time.time() - t0),
            "head": git(repo, "rev-parse", "--short", "HEAD").strip(), "summary": summary[-1:] if summary else [],
            "problems": [t for t, _, _ in signal] if code else [], "log": str(log)}


def report(results: list, previous: dict) -> str:
    L = [f"# Nightly checks {time.strftime('%Y-%m-%d %H:%M')}"]
    bad = [r for r in results if r["status"] != "PASS"]
    L.append(f"{len(results) - len(bad)} of {len(results)} passed." + (" Nothing needs you." if not bad else ""))
    for r in results:
        was = previous.get(r["name"])
        change = ""
        if was and was != r["status"]:
            change = "  (newly broken)" if r["status"] != "PASS" and was == "PASS" else "  (fixed)" if r["status"] == "PASS" else ""
        L.append(f"- {r['status']:<8} {r['name']}  {r['secs']}s  {r.get('head', '')}{change}  {' '.join(r.get('summary', []))[:80]}")
        for p in r.get("problems", [])[:3]:
            L.append(f"    {p[:160]}")
        if r["status"] != "PASS" and r.get("log"):
            L.append(f"    log: {r['log']}")
    return "\n".join(L) + "\n"


def run(args) -> int:
    jobs = config_jobs()
    if args.only:
        jobs = [j for j in jobs if j["name"] in args.only]
    if args.schedule:
        exe = Path(__file__).resolve().parent.parent / "lean.py"
        print("Run once in a terminal on the PC (it runs at 3:15 am while you are logged in):")
        print(f'schtasks /Create /TN "lean nightly" /SC DAILY /ST 03:15 /TR "python \\"{exe}\\" nightly" /F')
        return 0
    if not jobs:
        print('lean nightly: no jobs. Add "nightly": [...] to ~/.lean/config.json (see tools/README.md).')
        return 1
    logdir = STATE / "logs" / "nightly" / time.strftime("%Y-%m-%d")
    logdir.mkdir(parents=True, exist_ok=True)
    hist_file = STATE / "nightly.json"
    try:
        history = json.loads(hist_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        history = []
    previous = {r["name"]: r["status"] for r in history[-1]["results"]} if history else {}
    results = [run_job(j, logdir) for j in jobs]
    text = report(results, previous)
    (STATE / "NIGHTLY.md").write_text(text, encoding="utf-8")
    history = (history + [{"at": time.strftime("%Y-%m-%dT%H:%M"), "results": results}])[-30:]
    hist_file.write_text(json.dumps(history, indent=1), encoding="utf-8")
    print(text, end="")
    return 0 if all(r["status"] == "PASS" for r in results) else 1
