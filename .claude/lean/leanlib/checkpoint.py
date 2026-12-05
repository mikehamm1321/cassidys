"""lean checkpoint / lean resume: pick up where the last session stopped, in under 40 lines.

    lean checkpoint "next: wire the export button; tests for totals pass"   save (overwrites; current state only)
    lean resume [REPO]                                                     brief + last checkpoint + what moved since

A checkpoint is one small JSON file per branch on the repo's `claude/lean-checkpoints` branch (see store.py),
so a new session on any machine finds it. The shared copy is the technical handoff: branch, commit, uncommitted
paths and, from a private repo, the note and open tasks. ~/.lean/checkpoints keeps the whole of it on this machine,
including the goal and the latest ask and reply, which are never committed. The hooks write one by themselves
(at compaction, after a merge or finished step, every ten minutes at Stop); the SessionStart hook prints it.
"""
import os
import re
from pathlib import Path

from . import projects, store
from .common import find_repo, git


def save(args) -> int:
    from . import hooks
    repo = find_repo(args.repo)
    note = " ".join(args.note).strip()
    if not note:
        print('lean checkpoint: give a note, e.g. lean checkpoint "goal: X; done: Y; next: Z; blocked: W"')
        return 2
    session, transcript = current_session(repo)
    status = hooks.checkpoint_now(str(repo), "handoff", session, transcript, note=note)
    where = {"pushed": f"shared on origin/{store.REF}", "local": "saved here (not pushed: no origin or offline)",
             "failed": "saved in ~/.lean only"}.get(status, status)
    print(f"Checkpoint for {repo.name}: {where}. A new session in this repo, here or in the cloud, starts from it.")
    return 0


def current_session(repo: Path) -> tuple:
    """This session's id and transcript, from Claude Code's environment or the newest transcript for this folder."""
    sid = os.environ.get("CLAUDE_SESSION_ID") or os.environ.get("CLAUDE_CODE_SESSION_ID") or ""
    base = Path.home() / ".claude" / "projects"
    cands = sorted(base.glob("*/*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True) if base.is_dir() else []
    key = re.sub(r"[^A-Za-z0-9]", "-", str(repo))
    for p in cands:
        if (sid and p.stem == sid) or (not sid and p.parent.name == key):
            return p.stem, str(p)
    return sid, ""


def resume(args) -> int:
    from . import hooks
    repo = find_repo(args.repo)
    projects.brief(type("A", (), {"repo": str(repo)})())
    branch = git(repo, "branch", "--show-current").strip()
    newest, mine = store.latest(repo, branch)
    if not newest:
        print("Checkpoint: none saved yet (hooks save one by themselves; or lean checkpoint \"note\").")
        return 0
    for d in [x for x in (mine, newest) if x][: 1 if mine is newest else 2]:
        print("\n".join(hooks.fmt_checkpoint(d)))
        if d.get("head"):
            since = git(repo, "log", "--oneline", f"{d['head']}..HEAD").splitlines()
            if since:
                print(f"  {len(since)} commits on this branch since then; newest: {since[0][:90]}")
    return 0
