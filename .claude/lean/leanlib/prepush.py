"""Before `git push`: the repo's own quick checks on the files this branch changed, so CI does not fail on them.

Only checks a repo already uses: Prettier where the package installs it and has a Prettier config or a script that
runs it; Ruff or Black where pyproject.toml configures them and the tool is installed. Only the changed files, so it
takes seconds. A failure stops the push with the files and the fix command; a check that cannot run (no tool, no
config, too slow) lets the push go. `LEAN_PREPUSH=0 git push` skips it.
Run by the PreToolUse hook; also `lean prepush` by hand.
"""
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

BUDGET = 8.0  # seconds for all checks (the hook itself is given 10)
PRETTIER_EXT = {".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".json", ".md", ".mdx", ".css", ".scss",
                ".html", ".yml", ".yaml", ".vue", ".svelte", ".graphql"}
PRETTIER_CONFIGS = (".prettierrc", ".prettierrc.json", ".prettierrc.js", ".prettierrc.cjs", ".prettierrc.mjs",
                    ".prettierrc.yaml", ".prettierrc.yml", ".prettierrc.toml", "prettier.config.js", "prettier.config.cjs",
                    "prettier.config.mjs")


def _git(repo: Path, *args) -> str:
    try:
        return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return ""


def changed_files(repo: Path) -> list:
    """Files this branch changed and still has, against its upstream or the default branch."""
    base = ""
    for ref in ("@{upstream}", "origin/HEAD", "origin/main", "origin/master"):
        base = _git(repo, "merge-base", "HEAD", ref)
        if base:
            break
    if not base:
        return []
    out = _git(repo, "diff", "--name-only", "--diff-filter=ACMR", f"{base}...HEAD")
    return [repo / f for f in out.splitlines() if f and (repo / f).is_file()]


def _uses_prettier(root: Path) -> bool:
    if any((root / c).exists() for c in PRETTIER_CONFIGS):
        return True
    try:
        pkg = json.loads((root / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return "prettier" in pkg or any("prettier" in str(v) for v in (pkg.get("scripts") or {}).values())


def _prettier_root(f: Path, repo: Path) -> Path | None:
    d = f.parent
    while True:
        exe = d / "node_modules" / ".bin" / ("prettier.cmd" if os.name == "nt" else "prettier")
        if exe.exists() and _uses_prettier(d):
            return d
        if d == repo or d.parent == d:
            return None
        d = d.parent


def _run(cmd: list, cwd: Path, left: float) -> tuple:
    if left <= 0.5:
        return None, ""
    try:
        p = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=left)
        return p.returncode, (p.stdout + p.stderr).strip()
    except (OSError, subprocess.TimeoutExpired):
        return None, ""


def check(repo: Path) -> list:
    """Problems found: [(check name, files, fix command, output)]. Empty when clean or nothing could run."""
    start = time.time()
    left = lambda: BUDGET - (time.time() - start)
    files = changed_files(repo)
    problems = []
    groups = {}
    for f in files:
        if f.suffix.lower() in PRETTIER_EXT:
            root = _prettier_root(f, repo)
            if root:
                groups.setdefault(root, []).append(f)
    for root, fs in groups.items():
        exe = root / "node_modules" / ".bin" / ("prettier.cmd" if os.name == "nt" else "prettier")
        rel = [str(f.relative_to(root)) for f in fs]
        code, out = _run([str(exe), "--check", "--ignore-unknown", *rel], root, left())
        if code:
            bad = [ln.split("] ", 1)[-1].strip() for ln in out.splitlines() if ln.startswith("[warn]") and "Code style" not in ln]
            bad = bad or rel
            problems.append(("Prettier", bad, f"cd {root} && npx prettier --write {' '.join(bad)}", out))
    py = [f for f in files if f.suffix == ".py"]
    pyproject = repo / "pyproject.toml"
    conf = pyproject.read_text(encoding="utf-8", errors="replace") if py and pyproject.exists() else ""
    rel = [str(f.relative_to(repo)) for f in py]
    if "[tool.ruff" in conf and shutil.which("ruff"):
        code, out = _run(["ruff", "format", "--check", *rel], repo, left())
        if code:
            problems.append(("Ruff format", rel, f"ruff format {' '.join(rel)}", out))
        code, out = _run(["ruff", "check", *rel], repo, left())
        if code:
            problems.append(("Ruff", rel, f"ruff check --fix {' '.join(rel)}", out))
    elif "[tool.black" in conf and shutil.which("black"):
        code, out = _run(["black", "--check", "-q", *rel], repo, left())
        if code:
            problems.append(("Black", rel, f"black {' '.join(rel)}", out))
    return problems


def reason(problems: list) -> str:
    L = ["lean: the repo's own checks fail on files this branch changes, so CI would fail too. Fix, commit, then push "
         "(LEAN_PREPUSH=0 git push skips this check):"]
    for name, files, fix, out in problems:
        L.append(f"- {name}: {', '.join(files[:12])}{' …' if len(files) > 12 else ''}")
        L.append(f"  fix: {fix[:400]}")
        tail = [ln for ln in out.splitlines() if ln.strip()][-8:]
        L += [f"  {ln[:200]}" for ln in tail]
    return "\n".join(L)[:6000]


def run(args) -> int:
    from .common import find_repo
    problems = check(find_repo(None))
    print(reason(problems) if problems else "lean prepush: nothing to fix (or no check this repo uses could run)")
    return 1 if problems else 0
