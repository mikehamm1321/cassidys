"""Shared bits: where repos live, git helpers, size estimates."""
import json
import os
import subprocess
import sys
from pathlib import Path

HOME = Path.home()
STATE = Path(os.environ["LEAN_HOME"]).expanduser() if os.environ.get("LEAN_HOME") else HOME / ".lean"  # per machine, never synced
SCRIPTS = Path(__file__).resolve().parent.parent  # <skill>/scripts
SKILL = SCRIPTS.parent
TOOLS = SKILL.parent.parent if SKILL.parent.name == "skills" else None  # the repo/plugin copy only


def tokens(chars: int) -> int:
    """Rough token estimate: about 4 characters per token for English and code."""
    return (chars + 3) // 4


def fmt_tokens(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}k"
    return str(n)


def roots() -> list:
    env = os.environ.get("LEAN_ROOTS")
    if env:
        return [Path(p) for p in env.split(os.pathsep) if p]
    cfg = STATE / "config.json"
    if cfg.exists():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8-sig"))
            if data.get("roots"):
                return [Path(p).expanduser() for p in data["roots"]]
        except (OSError, ValueError):
            pass
    # Nothing configured: the folder that holds the current repo (C:/Dev/x -> C:/Dev, /home/user/x -> /home/user).
    here = Path.cwd()
    for cand in [here] + list(here.parents):
        if (cand / ".git").exists():
            return [cand.parent]
    return [here]


def repos() -> list:
    """Every git repo directly under a root (and the roots themselves if they are repos)."""
    found, seen = [], set()
    for root in roots():
        if not root.is_dir():
            continue
        cands = [root] + sorted(p for p in root.iterdir() if p.is_dir())
        for p in cands:
            if (p / ".git").exists():
                key = str(p.resolve()).lower()
                if key not in seen:
                    seen.add(key)
                    found.append(p)
    return found


def find_repo(name_or_path: str | None) -> Path:
    if not name_or_path:
        p = Path.cwd()
        for cand in [p] + list(p.parents):
            if (cand / ".git").exists():
                return cand
        return p
    p = Path(name_or_path)
    if p.is_dir():
        return p
    for r in repos():
        if r.name.lower() == name_or_path.lower():
            return r
    raise SystemExit(f"lean: no repo named {name_or_path!r} under {', '.join(map(str, roots()))}")


def git(repo: Path, *args: str) -> str:
    try:
        out = subprocess.run(["git", "-c", "core.quotepath=false", "-C", str(repo), *args], capture_output=True, text=True,
                             encoding="utf-8", errors="replace", timeout=300)
        return out.stdout if out.returncode == 0 else ""
    except subprocess.TimeoutExpired:
        print(f"lean: git {args[0]} timed out in {repo}; results for it are incomplete", file=sys.stderr)
        return ""
    except OSError:
        return ""
