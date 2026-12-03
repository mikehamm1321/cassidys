"""lean baseline save NAME / lean baseline compare NAME: before-and-after numbers for the token work.

Token side (measured from transcripts): sessions, requests, average starting context, effective tokens per
session and per request, share on helpers. Throughput side (measured from git): commits and changed lines
across all repos in the same window, and effective tokens per commit. Subscription meters cannot be read
from disk: note the /usage percentage by hand with --usage (e.g. --usage 34 for "34% of the week").
"""
import json
import time
from pathlib import Path

from . import audit
from .common import HOME, STATE, fmt_tokens, git, repos

KEYS = [("sessions", "sessions", False), ("requests_per_session", "requests / session", False),
        ("start_avg", "starting context", True), ("effective_per_session", "effective tokens / session", True),
        ("effective_per_request", "effective tokens / request", True), ("helper_share", "share on helpers %", False),
        ("commits", "commits (all repos)", False), ("lines_changed", "lines changed", False),
        ("effective_per_commit", "effective tokens / commit", True), ("usage_pct", "/usage % (typed in)", False)]


def throughput(days: int) -> tuple:
    commits = lines = 0
    for r in repos():
        out = git(r, "log", f"--since={days} days ago", "--no-merges", "--pretty=tformat:@", "--shortstat")
        for line in out.splitlines():
            if line == "@":
                commits += 1
            elif "changed" in line:
                nums = [int(w) for w in line.replace(",", " ").split() if w.isdigit()]
                lines += sum(nums[1:])
    return commits, lines


def measure(days: int, transcripts: Path) -> dict:
    sessions = [audit.parse_session(f) for f in audit.transcript_files(transcripts, days)]
    sm = audit.summarize(sessions)
    eff = sm.get("effective", {})
    total = eff.get("lead", 0) + eff.get("helpers", 0)
    reqs = sum(p["requests"] for p in sm["projects"].values())
    n = max(1, sm["sessions"])
    commits, lines = throughput(days)
    return {"days": days, "at": time.strftime("%Y-%m-%d"), "sessions": sm["sessions"], "requests_per_session": round(reqs / n, 1),
            "start_avg": sm["start_avg"], "effective_per_session": round(total / n), "effective_per_request": round(total / max(1, reqs)),
            "helper_share": round(100 * eff.get("helpers", 0) / total, 1) if total else 0, "commits": commits,
            "lines_changed": lines, "effective_per_commit": round(total / commits) if commits else None}


def show(v, tok: bool) -> str:
    if v is None:
        return "-"
    return fmt_tokens(int(v)) if tok else str(v)


def run(args) -> int:
    base = Path(args.transcripts) if args.transcripts else HOME / ".claude" / "projects"
    d = STATE / "baselines"
    d.mkdir(parents=True, exist_ok=True)
    now = measure(args.days, base)
    if args.usage is not None:
        now["usage_pct"] = args.usage
    if args.action == "save":
        (d / f"{args.name}.json").write_text(json.dumps(now, indent=1), encoding="utf-8")
        print(f"Saved baseline {args.name!r} ({args.days} days to {now['at']}): {now['sessions']} sessions, "
              f"{now['commits']} commits, {show(now['effective_per_session'], True)} effective tokens per session.")
        return 0
    try:
        old = json.loads((d / f"{args.name}.json").read_text(encoding="utf-8"))
    except OSError:
        print(f"lean baseline: no baseline {args.name!r}; saved ones: {', '.join(p.stem for p in d.glob('*.json')) or 'none'}")
        return 1
    print(f"{'':28} {old['at'] + ' (' + str(old['days']) + 'd)':>16} {now['at'] + ' (' + str(now['days']) + 'd)':>16}  change")
    for key, label, tok in KEYS:
        a, b = old.get(key), now.get(key)
        if a is None and b is None:
            continue
        ch = f"{(b - a) * 100 / a:+.0f}%" if isinstance(a, (int, float)) and isinstance(b, (int, float)) and a else ""
        print(f"{label:28} {show(a, tok):>16} {show(b, tok):>16}  {ch}")
    print("Lower is better for tokens; higher for commits and lines. Compare windows of the same length.")
    return 0
