"""Before `git push`: the repo's own quick checks on the files this branch changed, so CI does not fail on them.
It checks what the push sends (the committed version of each file), not the working copy, and never writes a file:
an uncommitted fix does not let a bad commit through, and an uncommitted mess does not stop a good push.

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


def _run(cmd: list, cwd: Path, left: float, stdin: str | None = None) -> tuple:
    if left <= 0.5:
        return None, ""
    try:
        p = subprocess.run(cmd, cwd=str(cwd), input=stdin, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=left)
        # with stdin the output is the formatted file, compared as is; otherwise the report, both streams
        return p.returncode, p.stdout if stdin is not None else (p.stdout + p.stderr).strip()
    except (OSError, subprocess.TimeoutExpired):
        return None, ""


def dirty(repo: Path) -> set:
    """Tracked files whose working copy differs from the commit (staged or not): what is checked for them is the
    committed version, because that is what the push sends."""
    out = _git(repo, "diff", "--name-only", "HEAD")
    return {(repo / f).resolve() for f in out.splitlines() if f}


def _committed(repo: Path, f: Path) -> str | None:
    rel = f.resolve().relative_to(repo.resolve()).as_posix()
    try:
        p = subprocess.run(["git", "-C", str(repo), "show", f"HEAD:{rel}"], capture_output=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else None


def check(repo: Path) -> list:
    """Problems found in the commits being pushed: [(check name, files, fix command, output)].
    Empty when clean or when nothing could run. Never writes a file."""
    start = time.time()
    left = lambda: BUDGET - (time.time() - start)
    files = changed_files(repo)
    changed_here = dirty(repo)
    problems = []
    groups = {}
    for f in files:
        if f.suffix.lower() in PRETTIER_EXT:
            root = _prettier_root(f, repo)
            if root:
                groups.setdefault(root, []).append(f)
    for root, fs in groups.items():
        exe = str(root / "node_modules" / ".bin" / ("prettier.cmd" if os.name == "nt" else "prettier"))
        bad = []
        clean = [f for f in fs if f.resolve() not in changed_here]
        if clean:
            rel = [f.relative_to(root).as_posix() for f in clean]
            code, out = _run([exe, "--check", "--ignore-unknown", *rel], root, left())
            if code == 1:  # 1: files need formatting; 2: Prettier itself failed, which says nothing about the files
                bad += [ln.split("] ", 1)[-1].strip() for ln in out.splitlines()
                        if ln.startswith("[warn]") and "Code style" not in ln] or rel
        for f in fs:
            if f.resolve() in changed_here:
                text = _committed(repo, f)
                if text is None:
                    continue
                rel = f.relative_to(root).as_posix()
                code, out = _run([exe, "--stdin-filepath", rel], root, left(), stdin=text)
                if code == 0 and out != text:
                    bad.append(rel)
        if bad:
            note = (" (also has uncommitted edits: --write formats those too, so commit only what belongs in this push)"
                    if any(f.resolve() in changed_here for f in fs if f.relative_to(root).as_posix() in bad) else "")
            problems.append(("Prettier", bad, f"cd {root} && npx prettier --write {' '.join(bad)}, then commit{note}", ""))
    py = [f for f in files if f.suffix == ".py"]
    pyproject = repo / "pyproject.toml"
    conf = pyproject.read_text(encoding="utf-8", errors="replace") if py and pyproject.exists() else ""
    if "[tool.ruff" in conf and shutil.which("ruff"):
        tools = [("Ruff format", ["ruff", "format", "--check"], ["ruff", "format", "--check", "--stdin-filename"], "ruff format"),
                 ("Ruff", ["ruff", "check"], ["ruff", "check", "--stdin-filename"], "ruff check --fix")]
    elif "[tool.black" in conf and shutil.which("black"):
        tools = [("Black", ["black", "--check", "-q"], ["black", "--check", "-q", "--stdin-filename"], "black")]
    else:
        tools = []
    for name, cmd, stdin_cmd, fix in tools:
        bad, outs = [], []
        clean = [f.relative_to(repo).as_posix() for f in py if f.resolve() not in changed_here]
        if clean:
            code, out = _run(cmd + clean, repo, left())
            if code == 1:
                bad += clean
                outs.append(out)
        for f in py:
            if f.resolve() in changed_here:
                text = _committed(repo, f)
                rel = f.relative_to(repo).as_posix()
                if text is not None:
                    code, _ = _run(stdin_cmd + [rel, "-"], repo, left(), stdin=text)
                    if code == 1:
                        bad.append(rel)
        if bad:
            problems.append((name, bad, f"{fix} {' '.join(bad)}, then commit", "\n".join(outs)))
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
