"""Checkpoints that survive the machine: small JSON files on their own branch of the repo's origin.

Branch `claude/lean-checkpoints` (override: LEAN_CHECKPOINT_REF) holds only lean's files, never code:
    checkpoints/<work-branch>.json   the latest handoff for that branch (note, state, when)
    sessions/<date>-<id>.json        one measurement per session (context size, output by kind, savings)
Written with git plumbing and a throwaway index, so the working tree, the index and the current branch are
never touched, and nothing appears in a pull request. A new session anywhere (cloud container, the PC)
fetches the branch and reads the newest checkpoint. With no origin or no network the same commit stays
local (refs/lean/checkpoints) and in ~/.lean, and the next push carries it.

What leaves the machine is cleaned first, in one place: every file lean commits passes `shared_copy` inside
`_commit`, whichever path wrote it (automatic, manual, offline, before compaction, deferred push). Credential-shaped
text is replaced (`redact`). What is shared is the technical handoff: git state, the written note and the open tasks,
the last two only when the repo is known to be private (a folder origin, or a GitHub repo the API does not show without
credentials, checked once a week; any doubt counts as public). The raw conversation (first ask, latest ask and reply)
is never committed: it stays in ~/.lean on the machine that wrote it.

A push is always one new commit on origin's own tip, never this machine's unpushed commits: the files those changed
are carried onto it (when origin changed the same file meanwhile, the newer copy wins) and cleaned again on the way.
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
LOCAL_FIELDS = ("goal", "last_user", "last_reply")  # the raw conversation: never committed, kept in ~/.lean
PRIVATE_FIELDS = ("tasks", "note")                  # the written handoff: committed only from private repos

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


def has_handoff(data) -> bool:
    return isinstance(data, dict) and any(data.get(k) for k in PRIVATE_FIELDS)


def shared_copy(repo: Path, data: dict, private: bool | None = None) -> dict:
    """What may go into a commit (and so to origin): redacted, never the raw conversation, and the note and open
    tasks only when the repo is private. `private` is the caller's answer from is_private, when it already has one."""
    data = redact(data)
    if not isinstance(data, dict):
        return data
    drop = [k for k in LOCAL_FIELDS if k in data]
    if has_handoff(data) and not (is_private(repo) if private is None else private):
        drop += [k for k in PRIVATE_FIELDS if k in data]
    if not drop:
        return data
    held = any(data.get(k) for k in drop)
    data = {k: v for k, v in data.items() if k not in drop}
    if held:
        data["conversation"] = "kept on the machine that wrote it"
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


def _rev(repo: Path, ref: str) -> str:
    return _git(repo, "rev-parse", "--verify", "-q", ref)[1] if ref else ""


def _commit(repo: Path, files: dict, base: str, message: str) -> str:
    """A commit on top of base with these files replaced (value None removes). Returns its id, or ''.
    The only place lean puts data into git: every file passes shared_copy here."""
    private = None  # asked at most once per commit, and only when a file holds a note or tasks
    with tempfile.TemporaryDirectory() as d:
        env = {"GIT_INDEX_FILE": str(Path(d) / "index")}
        if base:
            _git(repo, "read-tree", base, env=env)
        for path, data in files.items():
            if data is None:
                _git(repo, "update-index", "--force-remove", path, env=env)
                continue
            if private is None and has_handoff(data):
                private = is_private(repo)
            clean = shared_copy(repo, data, private=bool(private))
            code, blob = _git(repo, "hash-object", "-w", "--stdin", input_text=json.dumps(clean, indent=1, ensure_ascii=False))
            if code != 0:
                return ""
            _git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=env)
        code, tree = _git(repo, "write-tree", env=env)
        if code != 0:
            return ""
        args = ["commit-tree", tree, "-m", message] + (["-p", base] if base else [])
        code, commit = _git(repo, *args)
        return commit if code == 0 else ""


def _old(path: str) -> bool:
    """A measurement past KEEP_DAYS (sessions/<date>-<id>.json), dropped so the branch stays small."""
    cutoff = time.strftime("%Y-%m-%d", time.gmtime(time.time() - KEEP_DAYS * 86400))
    return path.startswith("sessions/") and path[len("sessions/"):][:10] < cutoff


def _expired(repo: Path, base: str) -> dict:
    if not base:
        return {}
    _, out = _git(repo, "ls-tree", "--name-only", f"{base}:sessions")
    return {f"sessions/{x}": None for x in out.splitlines() if _old(f"sessions/{x}")}


def _remote_tip(repo: Path):
    """Origin's tip of the shared branch, fetched into refs/lean/remote: its id; '' when origin answers and has no
    such branch; None when origin cannot be reached."""
    if fetch(repo):
        return _rev(repo, REMOTE)
    code, _ = _git(repo, "ls-remote", "--exit-code", "origin", f"refs/heads/{REF}", timeout=8)
    if code == 2:  # reachable, no such branch (new, or removed on purpose): forget the stale copy
        _git(repo, "update-ref", "-d", REMOTE)
        return ""
    return None


def _blob(repo: Path, tip: str, path: str) -> str:
    return _rev(repo, f"{tip}:{path}") if tip else ""


def _pending(repo: Path, remote: str, local: str) -> dict:
    """{path: data} for the files this machine's unpushed commits (refs/lean/checkpoints ahead of origin) changed.
    A file origin also changed since they forked keeps the copy with the newer "at"; on a tie, origin's."""
    if not local or local == remote:
        return {}
    if remote and _git(repo, "merge-base", "--is-ancestor", local, remote)[0] == 0:
        return {}  # origin already has all of it
    fork = _git(repo, "merge-base", remote, local)[1] if remote else ""
    _, out = _git(repo, "log", "--format=", "--name-only", "--no-renames", f"{remote}..{local}" if remote else local)
    carry = {}
    for path in sorted({x.strip() for x in out.splitlines() if x.strip()}):
        mine = _blob(repo, local, path)
        theirs = _blob(repo, remote, path)
        if not mine or mine == theirs or _old(path):
            continue  # removed or expired here, or origin has the same copy
        data = read(repo, path, local)
        if data is None:
            continue
        if theirs and theirs != _blob(repo, fork, path):  # origin changed it too
            if data.get("at", "") <= (read(repo, path, remote) or {}).get("at", ""):
                continue
        carry[path] = data
    return carry


def write(repo: Path, files: dict, message: str, push: bool = True) -> str:
    """Commit files and push them to the shared branch; on a race, fetch and redo (3 tries).
    Returns 'pushed', 'local' (saved here, not pushed) or 'failed'.

    Online, the commit goes on origin's tip (or starts the branch) and carries what earlier writes here could not push
    (see _pending), so a deferred update is never dropped and this machine's own commits never leave it. Offline, with
    push=False or with no origin, it goes on refs/lean/checkpoints and waits for the next write that can push."""
    online = push and has_origin(repo)
    for _ in range(3):
        remote = _remote_tip(repo) if online else None
        local = _rev(repo, LOCAL)
        if remote is None:
            base, carry = local or _rev(repo, REMOTE), {}
        else:
            base, carry = remote, _pending(repo, remote, local)
            if not files and not carry:
                if local != remote and remote:
                    _git(repo, "update-ref", LOCAL, remote)
                return "pushed"  # nothing waiting
        commit = _commit(repo, {**_expired(repo, base), **carry, **files}, base, message)
        if not commit:
            return "failed"
        _git(repo, "update-ref", LOCAL, commit)
        if remote is None:
            return "local"
        code, _ = _git(repo, "push", "--quiet", "origin", f"{commit}:refs/heads/{REF}", timeout=30)
        if code == 0:
            _git(repo, "update-ref", REMOTE, commit)
            return "pushed"
    return "local"


def safe_name(branch: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", branch or "detached")[:120]


def save_checkpoint(repo: Path, data: dict, push: bool = True, extra: dict | None = None, message: str = "") -> str:
    """The one way a checkpoint is saved: the whole of it in ~/.lean (credentials redacted, conversation kept; it never
    leaves this machine from there), and through write() (so shared_copy) to the shared branch, with any extra files."""
    branch = data.get("branch") or "detached"
    data = redact(data)
    try:
        local = STATE / "checkpoints" / f"{repo.name}--{safe_name(branch)}.json"
        local.parent.mkdir(parents=True, exist_ok=True)
        local.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass
    files = {f"checkpoints/{safe_name(branch)}.json": data, **(extra or {})}
    return write(repo, files, message or f"checkpoint {branch}: {data.get('kind', 'auto')}", push)


def latest(repo: Path, branch: str = "", do_fetch: bool = True) -> tuple:
    """(newest checkpoint of any branch, the newest for this branch); either may be None."""
    if do_fetch:
        fetch(repo)
    found = []  # this machine's own copies first: on a tie they win over the shared copy, which may lack the conversation
    for p in (STATE / "checkpoints").glob(f"{repo.name}--*.json"):
        try:
            found.append(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            pass
    found += read_all(repo, "checkpoints")
    if not found:
        return None, None
    key = lambda d: d.get("at", "")
    mine = [d for d in found if d.get("branch") == branch]
    return max(found, key=key), (max(mine, key=key) if mine else None)
