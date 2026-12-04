import argparse
import os
import sys

from . import assets, audit, codex, codextrust, baseline, checkpoint, filters, floor, hooks, prepush, local, nightly, outline, projects, runner, search, section, selftest


def build() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="lean", description="Deterministic helpers that save Claude tokens.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("audit", help="measure Claude Code token use from transcripts")
    p.add_argument("--days", type=int, default=30)
    p.add_argument("--project")
    p.add_argument("--top", type=int, default=8)
    p.add_argument("--transcripts", help="folder of transcripts (default ~/.claude/projects)")
    p.add_argument("--transcript", action="append", help="one session's .jsonl (repeatable); ignores --days")
    p.add_argument("--no-simulate", action="store_true", help="skip replaying lean's filters on recorded output")
    p.add_argument("--history", action="store_true", help="per-session measurements saved by the hooks on the shared branch")
    p.add_argument("--codex", action="store_true", help="measure Codex sessions (~/.codex/sessions) instead")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=audit.run)

    p = sub.add_parser("floor", help="what a session carries before any work, and which parts you can change")
    p.set_defaults(fn=floor.run)

    p = sub.add_parser("prepush", help="the repo's own quick checks on files this branch changed (run before git push)")
    p.set_defaults(fn=prepush.run)

    p = sub.add_parser("run", help="run a command; full log to ~/.lean/logs, short summary out")
    p.add_argument("--name")
    p.add_argument("--lines", type=int, default=20, help="most lines to print (default 20)")
    p.add_argument("--logdir")
    p.add_argument("--timeout", type=float, default=3600)
    p.add_argument("--shell", action="store_true", help='run through the shell; pass the whole line as one argument: -- "a && b"')
    p.add_argument("--verbose", action="store_true", help="show problem lines even on success")
    p.add_argument("--explain", action="store_true", help="on failure, add a local model's first guess")
    p.add_argument("cmd", nargs=argparse.REMAINDER)
    p.set_defaults(fn=runner.run)

    p = sub.add_parser("codex-trust", help="by hand only: trust lean's exact Codex hooks in these repos (refuses a "
                                           "repo whose .codex/hooks.json holds anything else)")
    p.add_argument("repos", nargs="*", help="repo folders (default: this one)")
    p.add_argument("--codex", help="path to the codex CLI (default: the one on PATH)")
    p.set_defaults(fn=codextrust.run)

    p = sub.add_parser("hook", help="Claude Code hook entry point (reads the hook JSON on stdin)")
    p.add_argument("event", choices=sorted(hooks.HANDLERS) + ["bg", "exec"])
    p.add_argument("extra", nargs="*")
    p.set_defaults(fn=hooks.run)

    p = sub.add_parser("digest", help="print the summary view of a finished command's log (used by the hooks)")
    p.add_argument("log")
    p.add_argument("--code", type=int, default=0)
    p.add_argument("--mode", choices=["test", "log", "json", "cap"], default="cap")
    p.add_argument("--cmd", default="")
    p.add_argument("--session", default="")
    p.set_defaults(fn=hooks.digest)

    p = sub.add_parser("json", help="compact JSON on stdin (drop URL/id fields and empty values)")
    p.set_defaults(fn=lambda a: print(filters.view("json", sys.stdin.read(), 0, "[lean json]")) or 0)

    p = sub.add_parser("section", help="print one markdown section, or list headings")
    p.add_argument("file")
    p.add_argument("heading", nargs="?")
    p.add_argument("--newest", action="store_true", help="first sub-entry under the heading (newest log entry)")
    p.add_argument("--depth", type=int, default=3)
    p.add_argument("--max-lines", type=int, default=0)
    p.set_defaults(fn=section.run)

    p = sub.add_parser("outline", help="a code file's declarations with line ranges, or one of them")
    p.add_argument("file")
    p.add_argument("name", nargs="?")
    p.add_argument("--all", action="store_true", help="also nested members (methods, object keys)")
    p.add_argument("--max-lines", type=int, default=0)
    p.set_defaults(fn=outline.run)

    p = sub.add_parser("brief", help="one-screen brief of a repo")
    p.add_argument("repo", nargs="?")
    p.set_defaults(fn=projects.brief)

    p = sub.add_parser("changes", help="commits across every repo")
    p.add_argument("--since", default="3 days ago")
    p.add_argument("--repo")
    p.add_argument("--max", type=int, default=6)
    p.add_argument("--all", action="store_true", help="all branches")
    p.set_defaults(fn=projects.changes)

    p = sub.add_parser("index", help="build or refresh the search index")
    p.add_argument("--add", action="append", help="also index this folder (research notes etc.)")
    p.set_defaults(fn=search.index)

    p = sub.add_parser("search", help="ranked search across every repo")
    p.add_argument("query", nargs="+")
    p.add_argument("--repo")
    p.add_argument("-n", type=int, default=8)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=search.search)

    p = sub.add_parser("assets", help="LFS/Unreal asset size and duplicate report")
    p.add_argument("repo", nargs="?")
    p.add_argument("--depth", type=int, default=2)
    p.add_argument("--top", type=int, default=12)
    p.set_defaults(fn=assets.run)

    p = sub.add_parser("checkpoint", help="save where you stopped (overwrites; one per repo)")
    p.add_argument("note", nargs="*")
    p.add_argument("--repo")
    p.set_defaults(fn=checkpoint.save)

    p = sub.add_parser("resume", help="brief + last checkpoint + what moved since")
    p.add_argument("repo", nargs="?")
    p.set_defaults(fn=checkpoint.resume)

    p = sub.add_parser("nightly", help="run the checks listed in config; write ~/.lean/NIGHTLY.md")
    p.add_argument("--only", action="append")
    p.add_argument("--schedule", action="store_true", help="print the Windows Task Scheduler command")
    p.set_defaults(fn=nightly.run)

    p = sub.add_parser("baseline", help="save or compare before/after numbers")
    p.add_argument("action", choices=["save", "compare"])
    p.add_argument("name")
    p.add_argument("--days", type=int, default=14)
    p.add_argument("--usage", type=float, help="the /usage weekly percentage, typed in by hand")
    p.add_argument("--transcripts")
    p.set_defaults(fn=baseline.run)

    p = sub.add_parser("selftest", help="check lean on this machine; paste the result back")
    p.add_argument("--quick", action="store_true", help="skip the unit tests")
    p.set_defaults(fn=selftest.run)

    p = sub.add_parser("local", help="ask the local Ollama model (loopback only)")
    p.add_argument("--task", required=True)
    p.add_argument("--file", action="append")
    p.add_argument("--json", action="store_true")
    p.add_argument("--effort", choices=["low", "medium", "high"], default="low")
    p.add_argument("--max-tokens", type=int, default=6000)
    p.add_argument("--timeout", type=float, default=240)
    p.add_argument("--model")
    p.add_argument("--no-stdin", action="store_true")
    p.set_defaults(fn=local.run)
    return ap


def main(argv: list) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # Windows consoles default to cp1252
    args = build().parse_args(argv)
    try:
        return args.fn(args) or 0
    except BrokenPipeError:  # output piped into head and closed early: not an error
        try:
            sys.stdout = open(os.devnull, "w")
        except OSError:
            pass
        return 0
