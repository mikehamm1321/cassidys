"""lean brief / lean changes: what a project is and what moved, from git and the files, with no model."""
import json
import re
from collections import Counter
from pathlib import Path

from . import section
from .common import find_repo, fmt_tokens, git, repos, tokens

INSTRUCTION_FILES = ("CLAUDE.md", "AGENTS.md", "README.md")
STATE_DOCS = ("docs/PROGRESS.md", "PROGRESS.md", "docs/PROJECT_STATE.md", "PROJECT_STATE.md", "docs/STATUS.md", "STATUS.md")
STATE_HEADINGS = ("current state", "where things stand", "status", "now", "next")


def check_commands(repo: Path) -> list:
    out = []
    pkg = repo / "package.json"
    if pkg.exists():
        try:
            scripts = json.loads(pkg.read_text(encoding="utf-8-sig")).get("scripts", {})
            runner = "pnpm" if (repo / "pnpm-lock.yaml").exists() else "npm run"
            # npm init's placeholder test only fails; it is not a check
            out += [f"{runner} {k}" for k in ("check", "test", "typecheck", "lint", "build")
                    if k in scripts and "no test specified" not in str(scripts[k])]
        except (OSError, ValueError):
            pass
    for f in ("scripts/check.mjs", "scripts/check.sh", "scripts/check.py", "Makefile", "pyproject.toml"):
        if (repo / f).exists():
            out.append({"Makefile": "make", "pyproject.toml": "pytest (pyproject.toml)"}.get(f, f))
    return out


def current_state(repo: Path, max_lines: int = 25) -> list:
    for rel in STATE_DOCS:
        p = repo / rel
        if not p.exists():
            continue
        lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
        hs = section.headings(lines)
        for k, (_, _, t) in enumerate(hs):
            if any(t.lower().startswith(h) for h in STATE_HEADINGS):
                a, b = section.span(lines, hs, k)
                body = [x for x in lines[a:b] if x.strip()][: max_lines]
                return [f"{rel} > {t}  (whole file ~{fmt_tokens(tokens(sum(map(len, lines))))} tokens)"] + body
        return [f"{rel} (no 'Current state' heading; first lines)"] + [x for x in lines[:max_lines] if x.strip()]
    return []


def brief(args) -> int:
    repo = find_repo(args.repo)
    L = [f"# {repo.name}  ({git(repo, 'branch', '--show-current').strip() or 'no branch'})"]
    status = git(repo, "status", "--porcelain").splitlines()
    if status:
        L.append(f"Uncommitted: {len(status)} paths")
    log = git(repo, "log", "-6", "--date=short", "--pretty=%ad %h %s").splitlines()
    if log:
        L.append("Recent commits:")
        L += [f"  {x[:110]}" for x in log]
    files = git(repo, "ls-files").splitlines()
    top = Counter(f.split("/")[0] if "/" in f else "." for f in files)
    L.append(f"Tracked files: {len(files)}  top folders: " + ", ".join(f"{k} {v}" for k, v in top.most_common(8)))
    docs = []
    for f in INSTRUCTION_FILES:
        p = repo / f
        if p.exists():
            docs.append(f"{f} ~{fmt_tokens(tokens(p.stat().st_size))}")
    if docs:
        L.append("Instructions: " + ", ".join(docs))
    cmds = check_commands(repo)
    if cmds:
        L.append("Checks: " + ", ".join(cmds))
    state = current_state(repo)
    if state:
        L.append("State: " + state[0])
        L += [f"  {x[:160]}" for x in state[1:]]
    print("\n".join(L))
    return 0


def shortstat(repo: Path, since: str, all_branches: bool) -> str:
    """Sum of files, insertions and deletions over the commits since a date (works without a reflog)."""
    out = git(repo, "log", f"--since={since}", "--no-merges", "--pretty=tformat:", "--shortstat", "--all" if all_branches else "HEAD")
    f = i = d = 0
    for line in out.splitlines():
        for n, word in re.findall(r"(\d+) (file|insertion|deletion)", line):
            if word == "file":
                f += int(n)
            elif word == "insertion":
                i += int(n)
            else:
                d += int(n)
    return f", {f} file changes, +{i} -{d}" if f else ""


def changes(args) -> int:
    any_found = False
    for repo in repos():
        if args.repo and args.repo.lower() not in repo.name.lower():
            continue
        log = git(repo, "log", f"--since={args.since}", "--date=short", "--pretty=%ad %h %s", "--all" if args.all else "HEAD")
        commits = [x for x in log.splitlines() if x.strip()]
        dirty = git(repo, "status", "--porcelain").splitlines()
        if not commits and not dirty:
            continue
        any_found = True
        head = f"{repo.name}: {len(commits)} commits"
        if commits:
            head += shortstat(repo, args.since, args.all)
        if dirty:
            head += f", {len(dirty)} uncommitted"
        print(head)
        for c in commits[: args.max]:
            print(f"  {c[:110]}")
        if len(commits) > args.max:
            print(f"  ... {len(commits) - args.max} more")
    if not any_found:
        print(f"No commits since {args.since} in {len(repos())} repos.")
    return 0


