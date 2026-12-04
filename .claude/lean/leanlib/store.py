"""Checkpoints that survive the machine: small JSON files on their own branch of the repo's origin.

Branch `claude/lean-checkpoints` (override: LEAN_CHECKPOINT_REF) holds only lean's files, never code:
    checkpoints/<work-branch>.json   the latest handoff for that branch (note, state, when)
    sessions/<date>-<id>.json        one measurement per session (context size, output by kind, savings)
Written with git plumbing and a throwaway index, so the working tree, the index and the current branch are
never touched, and nothing appears in a pull request. A new session anywhere (cloud container, the PC)
fetches the branch and reads the newest checkpoint. With no origin or no network the same commit stays
local (refs/lean/checkpoints) and in ~/.lean, and the next push carries it.

What leaves the machine is cleaned first. Every string that goes into a commit has credential-shaped text replaced
(`redact`). The conversation fields (goal, last ask, last reply, tasks, the note) go to the shared branch only when
the repo is known to be private on GitHub (checked once a week without credentials: a public repo answers the API,
a private one does not; any doubt counts as public). Otherwise they stay in ~/.lean on this machine.
"""
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from .common import STATE

REF = os.environ.get("LEAN_CHECKPOINT_REF", "claude/lean-checkpoints")
LOCAL = "refs/lean/checkpoints"   # written here, then pushed
REMOTE = "refs/lean/remote"       # last fetched copy of the shared branch
ENV = {"GIT_TERMINAL_PROMPT": "0", "GIT_AUTHOR_NAME": "lean", "GIT_AUTHOR_EMAIL": "lean@localhost",
       "GIT_COMMITTER_NAME": "lean", "GIT_COMMITTER_EMAIL": "lean@localhost"}
KEEP_DAYS = 45
PRIVATE_FIELDS = ("goal", "last_user", "last_reply", "tasks", "note")  # shared only from private repos

SECRET_RES = [re.compile(p) for p in (
    r"sk-ant-[A-Za-z0-9_-]{16,}", r"sk-(?:proj-)?[A-Za-z0-9_-]{20,}", r"(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}",
    r"whsec_[A-Za-z0-9]{16,}", r"gh[pousr]_[A-Za-z0-9]{30,}", r"github_pat_[A-Za-z0-9_]{30,}", r"AKIA[0-9A-Z]{16}",
    r"AIza[0-9A-Za-z_-]{35}", r"xox[abpr]-[A-Za-z0-9-]{10,}", r"eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}",
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)",
    r"(?i)\bbearer\s+[A-Za-z0-9._~+/-]{16,}=*",
    r"[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]+@",  # a password inside a URL
)]
ASSIGN_RE = re.compile(r"(?i)\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|SERVICE_ROLE)[A-Z0-9_]*)"
                       r"(\s*[=:]\s*[\"']?)([^\s\"']{8,})")


def redact(value):
    """The same value with credential-shaped text replaced by [redacted]; dicts and lists are walked."""
    if isinstance(value, str):
        for r in SECRET_RES:
            value = r.sub("[redacted]", value)
        return ASSIGN_RE.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", value)
    if isinstance(value, dict):
        return {k: redact(v) for k, v in value.items()}
    if isinstance(value, list):
        return [redact(v) for v in value]
    return value


def is_private(repo: Path) -> bool:
    """True when the origin is a folder on this machine or network, or a GitHub repo that the API, asked without
    credentials, does not show. Cached for 7 days in ~/.lean/visibility.json. Any other host, offline, or any
    error: False."""
    url = _git(repo, "remote", "get-url", "origin", timeout=5)[1]
    if url and not re.match(r"^[a-z][a-z0-9+.-]*://|^[^/\\]+@[^/\\]+:", url, re.I) or url.lower().startswith("file://"):
        return True  # a path: the copy never leaves machines that already have the repo
    m = re.search(r"github\.com[:/]+([^/\s]+)/([^/\s]+?)(?:\.git)?/?$", url)
    if not m:
        return False
    slug = f"{m.group(1)}/{m.group(2)}"
    cache = STATE / "visibility.json"
    try:
        known = json.loads(cache.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        known = {}
    hit = known.get(slug)
    if hit and time.time() - hit.get("checked", 0) < 7 * 86400:
        return bool(hit.get("private"))
    private = False
    try:
        urllib.request.urlopen(urllib.request.Request(f"https://api.github.com/repos/{slug}",
                                                      headers={"User-Agent": "lean"}), timeout=4)
    except urllib.error.HTTPError as e:
        private = e.code == 404  # hidden from anonymous readers
    except Exception:
        return False  # unknown: not cached, asked again next time
    known[slug] = {"private": private, "checked": time.time()}
    try:
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps(known, indent=1), encoding="utf-8")
    except OSError:
        pass
    return private


def shared_copy(repo: Path, data: dict) -> dict:
    """What goes to the shared branch: redacted, and without the conversation unless the repo is private."""
    data = redact(data)
    if any(data.get(k) for k in PRIVATE_FIELDS) and not is_private(repo):
        data = {k: v for k, v in data.items() if k not in PRIVATE_FIELDS}
        data["conversation"] = "kept on the machine that wrote it (repo not known to be private)"
    return data


def _git(repo: Path, *args, input_text=None, env=None, timeout=20) -> tuple:
    try:
        p = subprocess.run(["git", "-c", "core.quotepath=false", "-c", "commit.gpgsign=false", "-C", str(repo), *args],
                           input=input_text, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=timeout, env={**os.environ, **ENV, **(env or {})})
        return p.returncode, p.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def has_origin(repo: Path) -> bool:
    return _git(repo, "remote", "get-url", "origin", timeout=5)[0] == 0


def fetch(repo: Path, timeout=8) -> bool:
    """Copy the shared branch to refs/lean/remote. False when offline, no origin, or no such branch yet."""
    if not has_origin(repo):
        return False
    code, _ = _git(repo, "fetch", "--quiet", "--no-tags", "origin", f"+refs/heads/{REF}:{REMOTE}", timeout=timeout)
    return code == 0


def _tips(repo: Path) -> list:
    """Shared tip first, then the local one if it differs (a write that could not be pushed)."""
    out = []
    for ref in (REMOTE, LOCAL):
        t = _git(repo, "rev-parse", "--verify", "-q", ref)[1]
        if t and t not in out:
            out.append(t)
    return out


def read(repo: Path, path: str, tip: str) -> dict | None:
    code, out = _git(repo, "show", f"{tip}:{path}")
    try:
        return json.loads(out) if code == 0 else None
    except ValueError:
        return None


def read_all(repo: Path, folder: str) -> list:
    """Every JSON file in folder across the shared and local tips (the newer copy of a path wins)."""
    seen = {}
    for tip in _tips(repo):
        _, out = _git(repo, "ls-tree", "--name-only", f"{tip}:{folder}")
        for name in out.splitlines():
            d = read(repo, f"{folder}/{name}", tip)
            if d and (name not in seen or d.get("at", "") > seen[name].get("at", "")):
                seen[name] = d
    return list(seen.values())


def _commit(repo: Path, files: dict, base: str, message: str) -> str:
    """A commit on top of base with these files replaced (value None removes). Returns its id, or ''."""
    with tempfile.TemporaryDirectory() as d:
        env = {"GIT_INDEX_FILE": str(Path(d) / "index")}
        if base:
            _git(repo, "read-tree", base, env=env)
        for path, data in files.items():
            if data is None:
                _git(repo, "update-index", "--force-remove", path, env=env)
                continue
            code, blob = _git(repo, "hash-object", "-w", "--stdin", input_text=json.dumps(redact(data), indent=1, ensure_ascii=False))
            if code != 0:
                return ""
            _git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=env)
        code, tree = _git(repo, "write-tree", env=env)
        if code != 0:
            return ""
        args = ["commit-tree", tree, "-m", message] + (["-p", base] if base else [])
        code, commit = _git(repo, *args)
        return commit if code == 0 else ""


def _expired(repo: Path, base: str) -> dict:
    """Old measurements to drop, so the branch stays small."""
    if not base:
        return {}
    cutoff = time.strftime("%Y-%m-%d", time.gmtime(time.time() - KEEP_DAYS * 86400))
    _, out = _git(repo, "ls-tree", "--name-only", f"{base}:sessions")
    return {f"sessions/{x}": None for x in out.splitlines() if x[:10] < cutoff}


def write(repo: Path, files: dict, message: str, push: bool = True) -> str:
    """Commit files on top of the shared branch and push; on a race, fetch and redo (3 tries).
    Returns 'pushed', 'local' (saved here, not pushed) or 'failed'."""
    online = push and has_origin(repo)
    for _ in range(3):
        fetched = online and fetch(repo)
        base = _git(repo, "rev-parse", "--verify", "-q", REMOTE if fetched else LOCAL)[1]
        if not base and fetched is False and online:
            base = _git(repo, "rev-parse", "--verify", "-q", LOCAL)[1]  # branch not on origin yet
        commit = _commit(repo, {**_expired(repo, base), **files}, base, message)
        if not commit:
            return "failed"
        _git(repo, "update-ref", LOCAL, commit)
        if not online:
            return "local"
        code, _ = _git(repo, "push", "--quiet", "origin", f"{commit}:refs/heads/{REF}", timeout=30)
        if code == 0:
            _git(repo, "update-ref", REMOTE, commit)
            return "pushed"
    return "local"


def safe_name(branch: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", branch or "detached")[:120]


def save_checkpoint(repo: Path, data: dict, push: bool = True) -> str:
    branch = data.get("branch") or "detached"
    local = STATE / "checkpoints" / f"{repo.name}--{safe_name(branch)}.json"
    local.parent.mkdir(parents=True, exist_ok=True)
    data = redact(data)
    local.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
    shared = shared_copy(repo, data) if push else data  # push=False stays in refs/lean/checkpoints until a later push
    return write(repo, {f"checkpoints/{safe_name(branch)}.json": shared}, f"checkpoint {branch}: {data.get('kind', 'auto')}", push)


def latest(repo: Path, branch: str = "", do_fetch: bool = True) -> tuple:
    """(newest checkpoint of any branch, the newest for this branch); either may be None."""
    if do_fetch:
        fetch(repo)
    found = read_all(repo, "checkpoints")
    for p in (STATE / "checkpoints").glob(f"{repo.name}--*.json"):
        try:
            found.append(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            pass
    if not found:
        return None, None
    key = lambda d: d.get("at", "")
    mine = [d for d in found if d.get("branch") == branch]
    return max(found, key=key), (max(mine, key=key) if mine else None)
