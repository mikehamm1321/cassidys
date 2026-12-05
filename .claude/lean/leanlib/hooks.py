"""Hooks: lean's few automatic parts. None of them changes, shortens or withholds anything an agent runs or reads.

Wired in a repo's .claude/settings.json and .codex/hooks.json (see tools/rollout.py), one entry point per event:
    lean.py hook session-start   this branch's handoff checkpoint (never another branch's) and the top of STATUS.md
    lean.py hook pre-bash        on `git push` only: stop a push the repo's own formatter fails on the changed files
    lean.py hook pre-compact     save the handoff checkpoint before the context is compacted
    lean.py hook stop            now and then, in the background: save the checkpoint and the session's usage numbers

Every handler reads the hook's JSON on stdin, never raises, and exits 0, so a lean problem never blocks work.
Codex runs the same handlers with `codex` after the event name. Off switches: LEAN_HOOKS=0 (all), LEAN_PREPUSH=0.
Another branch's handoff is read on purpose with `lean resume`.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .common import STATE, git

LEAN_PY = Path(__file__).resolve().parent.parent / "lean.py"
AUTO_EVERY = 600       # seconds between automatic checkpoints at Stop
HOST = "claude"        # "codex" when .codex/hooks.json calls `hook EVENT codex`


def py() -> str:
    return sys.executable.replace(chr(92), "/")


def lean_cmd() -> str:
    """How a session can call lean here (shown once at session start)."""
    return f"{shlex.quote(py())} -B {shlex.quote(str(LEAN_PY).replace(chr(92), '/'))}"


def emit(obj) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ------------------------------------------------------------------ usage counters

def stat(session: str, kind: str, before: int, after: int) -> None:
    try:
        p = STATE / "stats" / f"{session or 'none'}.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"at": now_iso(), "kind": kind, "before": before, "after": after}) + "\n")
    except OSError:
        pass


def read_stats(session: str) -> dict:
    out = {}
    p = STATE / "stats" / f"{session or 'none'}.jsonl"
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            try:
                d = json.loads(line)
            except ValueError:
                continue
            k = out.setdefault(d["kind"], {"calls": 0, "before": 0, "after": 0})
            k["calls"] += 1; k["before"] += d["before"]; k["after"] += d["after"]
    return out


# ------------------------------------------------------------------ transcripts

def _tail_lines(path: str, nbytes: int = 400_000) -> list:
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - nbytes))
            data = f.read().decode("utf-8", errors="replace")
        lines = data.splitlines()
        return lines[1:] if size > nbytes else lines
    except OSError:
        return []


def context_tokens(transcript: str) -> int:
    """Context size at the last request: input + cache write + cache read (the API's own numbers)."""
    for line in reversed(_tail_lines(transcript)):
        if '"usage"' not in line:
            continue
        try:
            d = json.loads(line)
        except ValueError:
            continue
        u = (d.get("message") or {}).get("usage")
        if d.get("type") == "assistant" and u and not d.get("isSidechain"):
            return int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0) + int(u.get("cache_read_input_tokens") or 0)
    return 0


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


def session_facts(transcript: str) -> dict:
    """Goal, latest ask, latest reply and open tasks, read from the transcript (no model)."""
    facts = {"goal": "", "last_user": "", "last_reply": "", "tasks": []}
    todos, tasks = None, {}
    try:
        f = open(transcript, encoding="utf-8", errors="replace")
    except (OSError, TypeError):
        return facts
    with f:
        for line in f:
            if '"response_item"' in line and '"message"' in line:  # a Codex rollout line
                try:
                    p = json.loads(line).get("payload") or {}
                except ValueError:
                    continue
                t = "\n".join(c.get("text", "") for c in p.get("content") or []
                              if isinstance(c, dict) and c.get("type") in ("input_text", "output_text")).strip()
                if p.get("role") == "user" and t and not t.startswith(("<", "# AGENTS.md instructions")):
                    facts["goal"] = facts["goal"] or t
                    facts["last_user"] = t
                elif p.get("role") == "assistant" and t:
                    facts["last_reply"] = t
                continue
            if '"type":"user"' not in line and '"type":"assistant"' not in line and '"type": "user"' not in line and '"type": "assistant"' not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("isSidechain") or d.get("isMeta"):
                continue
            msg = d.get("message") or {}
            if d.get("type") == "user":
                t = _text(msg.get("content")).strip()
                if t and not t.startswith("<") and not d.get("isCompactSummary") and "tool_use_id" not in line[:0]:
                    if not facts["goal"]:
                        facts["goal"] = t
                    facts["last_user"] = t
            elif d.get("type") == "assistant":
                for c in msg.get("content") or []:
                    if not isinstance(c, dict):
                        continue
                    if c.get("type") == "text" and c.get("text", "").strip():
                        facts["last_reply"] = c["text"].strip()
                    if c.get("type") == "tool_use":
                        inp = c.get("input") or {}
                        if c.get("name") == "TodoWrite" and isinstance(inp.get("todos"), list):
                            todos = inp["todos"]
                        elif c.get("name") == "TaskCreate":
                            tasks[c.get("id")] = {"subject": inp.get("subject") or inp.get("description", ""), "status": "pending"}
                        elif c.get("name") == "TaskUpdate" and inp.get("status"):
                            for k, v in tasks.items():
                                if str(inp.get("taskId")) in (k, v.get("id")) or inp.get("subject") == v["subject"]:
                                    v["status"] = inp["status"]
    if todos:
        facts["tasks"] = [f"[{t.get('status', '?')}] {t.get('content', '')[:120]}" for t in todos if t.get("status") != "completed"][:12]
    elif tasks:
        facts["tasks"] = [f"[{v['status']}] {v['subject'][:120]}" for v in tasks.values() if v["status"] != "completed"][:12]
    for k, n in (("goal", 600), ("last_user", 500), ("last_reply", 900)):
        facts[k] = " ".join(facts[k].split())[:n]
    return facts


# ------------------------------------------------------------------ checkpoints

def repo_root(cwd: str) -> Path | None:
    out = git(Path(cwd or "."), "rev-parse", "--show-toplevel").strip()
    return Path(out) if out else None


def repo_state(repo: Path) -> dict:
    head = git(repo, "rev-parse", "--short", "HEAD").strip()
    branch = git(repo, "branch", "--show-current").strip()
    dirty = git(repo, "status", "--porcelain").splitlines()
    commits = git(repo, "log", "--oneline", "-5").splitlines()
    return {"branch": branch, "head": head, "dirty": [x[3:] for x in dirty[:15]], "dirty_count": len(dirty),
            "recent_commits": [c[:100] for c in commits]}


def build_checkpoint(repo: Path, kind: str, session: str, transcript: str, note: str = "") -> dict:
    from . import store
    data = {"at": now_iso(), "kind": kind, "repo": repo.name, "session": session, **repo_state(repo)}
    if transcript:
        data.update(session_facts(transcript))
        data["context_tokens"] = context_tokens(transcript)
    prev = None
    if not note:
        # keep the last handoff note Claude wrote for this branch; the automatic state is refreshed around it
        _, prev = store.latest(repo, data["branch"], do_fetch=False)
    if note:
        data["note"], data["note_at"] = note[:2000], data["at"]
    elif prev and prev.get("note"):
        data["note"], data["note_at"] = prev["note"], prev.get("note_at", prev.get("at"))
    return data


def session_record(repo: Path, session: str, transcript: str) -> dict:
    from . import audit
    s = audit.parse_session(Path(transcript)) if transcript and Path(transcript).exists() else None
    rec = {"at": now_iso(), "repo": repo.name, "session": session, "lean": read_stats(session)}
    if s:
        rec.update({"requests": len(s["order"]), "max_context": s["max_context"], "start_context": s["start_context"],
                    "effective": s["effective"], "compactions": s.get("compactions", 0),
                    "usd": s["usd"], "usd_parts": {k: round(v, 4) for k, v in s["cost"].items()},
                    "asks": s["asks"], "quality": s["quality"], "models": dict(s["models"]),
                    "kinds": audit.by_kind([s])})
    return rec


def checkpoint_now(cwd: str, kind: str, session: str, transcript: str, note: str = "", push: bool = True) -> str:
    from . import store
    repo = repo_root(cwd)
    if not repo:
        return "no repo"
    data = build_checkpoint(repo, kind, session, transcript, note)
    extra = {}
    if session and transcript:
        extra[f"sessions/{time.strftime('%Y-%m-%d')}-{session[:8]}.json"] = session_record(repo, session, transcript)
    # store.save_checkpoint keeps the full copy in ~/.lean and commits only what shared_copy lets leave the machine
    return store.save_checkpoint(repo, data, push, extra, f"{kind} checkpoint {data['branch']}")


def background(kind: str, payload: dict) -> None:
    """Checkpoint in a detached process: the hook returns at once; git fetch/push never slows a turn."""
    try:
        p = STATE / "tmp" / f"{int(time.time() * 1000)}-{os.getpid()}.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(payload), encoding="utf-8")
        if os.environ.get("LEAN_BACKGROUND") == "0":  # inline (tests, debugging)
            bg(kind, str(p))
            return
        kw = {"creationflags": 0x00000008 | 0x00000200} if os.name == "nt" else {"start_new_session": True}
        subprocess.Popen([sys.executable, "-B", str(LEAN_PY), "hook", "bg", kind, str(p)], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, cwd=tempfile.gettempdir(), **kw)
    except OSError:
        pass


def sess_state(session: str) -> tuple:
    p = STATE / "sessions" / f"{re.sub(r'[^A-Za-z0-9_-]', '', session or 'none')[:60]}.json"
    try:
        return p, json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return p, {}


def save_state(p: Path, d: dict) -> None:
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(d), encoding="utf-8")
    except OSError:
        pass


def maybe_background(inp: dict, kind: str, every: int) -> None:
    p, st = sess_state(inp.get("session_id", ""))
    if time.time() - st.get("last_auto", 0) < every:
        return
    st["last_auto"] = time.time()
    save_state(p, st)
    background(kind, {"cwd": inp.get("cwd"), "session": inp.get("session_id", ""), "transcript": inp.get("transcript_path", "")})


# ------------------------------------------------------------------ handlers

def fmt_checkpoint(d: dict, short: bool = False) -> list:
    when = d.get("at", "?").replace("T", " ").replace("Z", " UTC")
    L = [f"Handoff checkpoint ({d.get('kind', 'auto')}) {when}, branch {d.get('branch') or '?'} at {d.get('head') or '?'}:"]
    if d.get("note"):
        L.append(f"  note ({(d.get('note_at') or '')[:16].replace('T', ' ')}): {d['note'][:1500]}")
    if not short:
        n = 250 if d.get("note") else 400  # Claude's own note says most of it already
        if d.get("goal"):
            L.append(f"  goal then: {d['goal'][:n]}")
        if d.get("last_user") and not d["goal"].startswith(d["last_user"][:200]) and not d["last_user"].startswith(d["goal"][:200]):
            L.append(f"  last ask: {d['last_user'][:300]}")
        if d.get("last_reply") and not d.get("note"):
            L.append(f"  last reply: {d['last_reply'][:500]}")
    if d.get("tasks"):
        L.append("  open tasks: " + "; ".join(d["tasks"][:8]))
    if d.get("dirty_count"):
        L.append(f"  uncommitted then: {d['dirty_count']} ({', '.join(d.get('dirty', [])[:5])})")
    return L


def status_lines(repo: Path, max_lines: int = 40, max_chars: int = 3000) -> list:
    for rel in ("STATUS.md", "docs/STATUS.md"):
        p = repo / rel
        if p.exists():
            lines = [x for x in p.read_text(encoding="utf-8", errors="replace").splitlines() if x.strip()]
            out, used = [], 0
            for x in lines[:max_lines]:
                if used + len(x) > max_chars:
                    break
                out.append(x)
                used += len(x) + 1
            more = len(lines) - len(out)
            return [f"{rel}:"] + out + ([f"({more} more lines: lean section {rel})"] if more > 0 else [])
    return []


def session_start(inp: dict) -> int:
    from . import store
    cwd = inp.get("cwd") or os.getcwd()
    repo = repo_root(cwd)
    if not repo:
        return 0
    source = inp.get("source", "startup")
    p, st = sess_state(inp.get("session_id", ""))
    st.setdefault("started", time.time())
    save_state(p, st)
    branch = git(repo, "branch", "--show-current").strip()
    # Only this branch's handoff: parallel sessions on other branches must not pull this one onto their task.
    # Another branch's checkpoint is read on purpose with `lean resume`.
    _, mine = store.latest(repo, branch, do_fetch=source != "compact") if branch else (None, None)
    L = []
    recent = time.strftime("%Y-%m-%d", time.gmtime(time.time() - 21 * 86400))
    if mine and mine.get("at", "") >= recent and mine.get("session") != inp.get("session_id"):
        L += fmt_checkpoint(mine, short=source in ("resume", "compact"))
    if source in ("startup", "clear"):
        L += status_lines(repo)
    if source != "resume":
        L.append(f"lean (optional, by hand): {lean_cmd()} outline|section|search|brief|resume|json|audit. "
                 "Nothing you run or read is shortened.")
    text = "\n".join(L)[:9000]
    if text:
        emit({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "[lean] " + text}})
    return 0


PUSH = re.compile(r"\bgit\s+(?:-C\s+(\"[^\"]+\"|'[^']+'|\S+)\s+)?(?:-c\s+\S+\s+)*push\b")
CD = re.compile(r"^\s*cd\s+(\"[^\"]+\"|'[^']+'|\S+)\s*&&")


def prepush(inp: dict, cmd: str) -> bool:
    """True when the push was stopped (the repo's own checks fail on changed files)."""
    m = PUSH.search(cmd)
    if not m or os.environ.get("LEAN_PREPUSH") == "0" or re.search(r"(^|\s)LEAN_PREPUSH=0\s", cmd) or "--delete" in cmd:
        return False
    where = m.group(1) or (CD.match(cmd).group(1) if CD.match(cmd) else "") or inp.get("cwd") or os.getcwd()
    where = os.path.expanduser(where.strip("\"'"))
    if not os.path.isabs(where):
        where = os.path.join(inp.get("cwd") or os.getcwd(), where)
    repo = repo_root(where)
    if not repo:
        return False
    from . import prepush as pp
    problems = pp.check(repo)
    if not problems:
        return False
    stat(inp.get("session_id", ""), "prepush-stopped", 1, 0)
    emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                 "permissionDecisionReason": pp.reason(problems)}})
    return True


def pre_bash(inp: dict) -> int:
    """Only `git push` is looked at; every other command runs exactly as written."""
    if inp.get("tool_name") not in (None, "Bash"):
        return 0
    prepush(inp, (inp.get("tool_input") or {}).get("command") or "")
    return 0


def pre_compact(inp: dict) -> int:
    checkpoint_now(inp.get("cwd") or os.getcwd(), "compact", inp.get("session_id", ""), inp.get("transcript_path", ""), push=False)
    background("push", {"cwd": inp.get("cwd"), "session": inp.get("session_id", ""), "transcript": ""})
    return 0


def stop(inp: dict) -> int:
    """Save a checkpoint now and then (in the background). Never asks Claude to stop or to hand off: a long session
    that is still on task is cheap to continue (cached context costs 2.5-10% of fresh input), and a fresh one pays
    the starting context again and re-learns what this one knows. Restarting is the user's call, at a task boundary."""
    if inp.get("agent_id"):
        return 0
    maybe_background(inp, "auto", AUTO_EVERY)
    return 0


def bg(kind: str, payload_path: str) -> int:
    try:
        payload = json.loads(Path(payload_path).read_text(encoding="utf-8"))
        Path(payload_path).unlink()
    except (OSError, ValueError):
        return 0
    from . import store
    if kind == "push":
        repo = repo_root(payload.get("cwd") or ".")
        if repo:
            store.write(repo, {}, "push", True)
        return 0
    checkpoint_now(payload.get("cwd") or ".", kind, payload.get("session", ""), payload.get("transcript", ""))
    return 0


HANDLERS = {"session-start": session_start, "pre-bash": pre_bash, "pre-compact": pre_compact, "stop": stop}


def run(args) -> int:
    global HOST
    if os.environ.get("LEAN_HOOKS") == "0":
        return 0
    if args.extra and args.extra[0] == "codex":
        HOST = "codex"
    try:
        if args.event == "bg":
            return bg(args.extra[0], args.extra[1])
        raw = sys.stdin.read() if not sys.stdin.isatty() else ""
        inp = json.loads(raw) if raw.strip() else {}
        fn = HANDLERS.get(args.event)
        return fn(inp) if fn else 0  # an event an older settings file still names (pre-read, post-tool): nothing
    except Exception as e:  # a lean problem must never block the agent
        try:
            with (STATE / "hook-errors.log").open("a", encoding="utf-8") as f:
                f.write(f"{now_iso()} {args.event}: {type(e).__name__}: {e}\n")
        except OSError:
            pass
        return 0
