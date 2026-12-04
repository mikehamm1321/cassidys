"""Claude Code hooks: lean runs by itself, with no command from anyone.

Wired in a repo's .claude/settings.json (see tools/rollout.py), one entry point per event:
    python3 lean.py hook session-start   SessionStart: the latest handoff checkpoint and the repo's STATUS
    python3 lean.py hook pre-bash        PreToolUse Bash: long-output commands run with the full log on disk
    python3 lean.py hook pre-read        PreToolUse Read: a whole read of a very long file gets its outline first
    python3 lean.py hook post-tool       PostToolUse: cap a huge result; checkpoint after a merge or a finished step
    python3 lean.py hook pre-compact     PreCompact: write the checkpoint; tell the summary what to keep
    python3 lean.py hook stop            Stop: checkpoint now and then (never interrupts)

Every handler reads the hook's JSON on stdin, never raises, and exits 0, so a lean problem never blocks work.
Off switches: LEAN_HOOKS=0 (all), LEAN_WRAP=0 (output filtering only), `LEAN=0 cmd` (one command).

Codex runs the same handlers from a repo's .codex/hooks.json with `codex` after the event name
(`lean.py hook pre-bash codex`). Its payloads match Claude Code's (tool_name "Bash", tool_input.command), but its
shell is Windows PowerShell on Windows and it cannot replace a tool's output afterwards, so there a long-output command
is rewritten to `lean.py hook exec codex ...`, which runs the original line (base64, no quoting) in PowerShell, keeps
the full log and prints the short view. On Linux and macOS (Codex cloud included) Codex's shell is bash or zsh, so the
same bash wrapper as Claude Code's is used, with the log in the temp folder (Codex's sandbox can write there). Codex has no Read tool, so pre-read never fires there. One command raw: end it with
`# LEAN=0`.
"""
import base64
import contextlib
import io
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
EVENT_EVERY = 120      # after a merge or a finished step
POST_CAP_CHARS = 20_000
READ_MD_CHARS = 24_000      # about 6k tokens
READ_CODE_CHARS = 48_000    # about 12k tokens
HOST = "claude"             # "codex" when .codex/hooks.json calls `hook EVENT codex`


def py() -> str:
    return sys.executable.replace("\\", "/")


def lean_cmd() -> str:
    """How a session should call lean here (shown to Claude)."""
    return f"{shlex.quote(py())} -B {shlex.quote(str(LEAN_PY).replace(chr(92), '/'))}"


def emit(obj) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ------------------------------------------------------------------ which commands get filtered

TEST_SCRIPTS = re.compile(r"^(test|tests|t|build|lint|typecheck|type-check|types|check|checks|tsc|e2e|ci|verify|validate)([:_-][\w:-]*)?$")
TEST_TOOLS = {"vitest", "jest", "pytest", "tsc", "eslint", "ruff", "mypy", "pyright", "playwright", "vue-tsc", "svelte-check",
              "biome", "prettier", "next", "vite", "turbo", "nx", "astro", "tox", "nox", "phpunit", "rspec", "ctest"}
NO_TEST = re.compile(r"(--watch\b|\bwatch\b|\bdev\b|\bstart\b|\bserve\b|\bpreview\b|--ui\b|--fix\b|--write\b|--init\b)")
LOG_CMDS = re.compile(r"^(gh run view .*--log|gh run watch|vercel logs|vercel inspect .*--logs|docker logs|kubectl logs|"
                      r"docker compose logs|fly logs|railway logs)\b")
READ_TOOLS = {"cat", "head", "tail", "nl", "grep", "egrep", "fgrep", "rg", "ag", "ls", "tree", "wc", "find", "sort",
              "uniq", "diff", "jq", "stat", "du", "awk", "sed", "column", "cut"}
GIT_READ = {"log", "diff", "show", "blame", "grep", "reflog", "shortlog", "ls-files", "ls-tree", "status", "branch",
            "tag", "for-each-ref", "rev-list", "cat-file", "whatchanged", "range-diff"}
UNSAFE = re.compile(r"[|;<>`\n]|\$\(|&")  # pipes, redirects, chains, substitutions: left as they are


def _strip(cmd: str) -> tuple:
    """Split off `cd DIR &&` prefixes and a trailing 2>&1; returns (prefix, core) or (None, None)."""
    s = cmd.strip()
    s = re.sub(r"\s+2>&1\s*$", "", s)
    prefix = ""
    while True:
        m = re.match(r"cd\s+(\"[^\"]*\"|'[^']*'|[^\s;&|]+)\s*&&\s*", s)
        if not m:
            break
        prefix += m.group(0)
        s = s[m.end():]
    if not s or UNSAFE.search(s):
        return None, None
    return prefix, s


TAIL_PIPE = re.compile(r"\s*(2>&1\s*)?\|\s*(tail|head)(\s+-n)?\s+-?\d+\s*$")


def split_tail(cmd: str) -> tuple:
    """`npm test 2>&1 | tail -40` -> ('npm test', ' | tail -40'): a test run cut by hand, wrapped the same way."""
    m = TAIL_PIPE.search(cmd or "")
    if not m:
        return cmd, ""
    return cmd[:m.start()], " | " + cmd[m.end() - len(m.group(0)):].split("|", 1)[1].strip()


def classify(cmd: str) -> str | None:
    """'test', 'log', 'json', 'cap' or None (leave the command alone). Only test-like and read-only shapes."""
    if not cmd or re.search(r"(^|\s)LEAN=0(\s|$)", cmd) or "lean.py" in cmd or "leanlib" in cmd:
        return None
    core_cmd, tail = split_tail(cmd)
    if tail:
        mode = classify(core_cmd)
        return mode if mode in ("test", "log") else None
    _, core = _strip(cmd)
    if core is None:
        return None
    try:
        words = shlex.split(core)
    except ValueError:
        return None
    while words and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", words[0]):
        words = words[1:]
    if not words:
        return None
    w0 = re.sub(r"\.(exe|cmd|bat)$", "", Path(words[0].replace("\\", "/")).name.lower())  # Windows: python.exe, npm.cmd
    rest = words[1:]
    line = " ".join([w0] + rest)
    if LOG_CMDS.match(line):
        return "log"
    if w0 in ("npm", "pnpm", "yarn", "bun"):
        sub = [w for w in rest if not w.startswith("-")]
        if not sub or NO_TEST.search(line):
            return None
        if sub[0] in ("test", "t", "build", "lint", "tsc"):
            return "test"
        if sub[0] in ("run", "run-script", "exec") and len(sub) > 1 and (TEST_SCRIPTS.match(sub[1]) or sub[1] in TEST_TOOLS):
            return "test"
        if sub[0] in ("ls", "list", "outdated", "audit", "view", "why"):
            return "cap"
        if w0 in ("pnpm", "yarn", "bun") and TEST_SCRIPTS.match(sub[0]):
            return "test"
        return None
    if w0 in ("npx", "pnpx", "bunx"):
        sub = [w for w in rest if not w.startswith("-")]
        if sub and sub[0] in TEST_TOOLS and not NO_TEST.search(line):
            return "test"
        return None
    if w0 in TEST_TOOLS and not NO_TEST.search(line):
        return "test" if w0 not in ("next", "vite", "astro") or (rest and rest[0] in ("build", "check", "lint")) else None
    if w0 in ("python", "python3", "py") and rest[:1] == ["-m"] and len(rest) > 1 and rest[1] in ("pytest", "unittest", "mypy", "ruff", "tox", "pyright"):
        return "test"
    if w0 == "node" and "--test" in rest:
        return "test"
    if (w0 == "cargo" and rest[:1] and rest[0] in ("test", "build", "check", "clippy")) or \
       (w0 == "go" and rest[:1] and rest[0] in ("test", "build", "vet")) or \
       (w0 in ("dotnet",) and rest[:1] and rest[0] in ("build", "test")) or \
       w0 in ("make", "gradle", "gradlew", "mvn", "ctest"):
        return "test" if not NO_TEST.search(line) else None
    if w0 == "gh":
        if rest[:1] == ["api"]:
            write = {"-f", "-F", "--field", "--raw-field", "--input"}
            if any(w in write or w.startswith(("--field=", "--raw-field=", "--input=")) for w in rest):
                return None
            for i, w in enumerate(rest):
                method = None
                if w in ("-X", "--method") and i + 1 < len(rest):
                    method = rest[i + 1]
                elif w.startswith("--method="):
                    method = w.split("=", 1)[1]
                elif w.startswith("-X") and len(w) > 2:
                    method = w[2:]
                if method is not None and method.upper() != "GET":
                    return None
                if w in ("--jq", "-q", "--template", "-t") or w.startswith(("--jq=", "--template=")):
                    return "cap"
            return "json"
        if len(rest) >= 2 and rest[1] in ("view", "list", "status", "checks", "diff"):
            return "json" if "--json" in rest else "cap"
        return None
    if w0 == "curl":
        bad = re.compile(r"^(-X|--request|-d|--data.*|-F|--form|-T|--upload-file|-o|--output|-O|--remote-name|-K|--config)$")
        for i, w in enumerate(rest):
            if bad.match(w.split("=")[0]):
                if w in ("-X", "--request") and i + 1 < len(rest) and rest[i + 1].upper() == "GET":
                    continue
                return None
        return "json"
    if w0 == "git":
        sub = [w for w in rest if not w.startswith("-")]
        if sub and sub[0] in GIT_READ:
            if sub[0] in ("branch", "tag") and any(w in ("-d", "-D", "-m", "-M", "--delete", "-f") for w in rest):
                return None
            return "cap"
        return None
    if w0 == "vercel" and rest[:1] and rest[0] in ("ls", "list", "inspect", "env", "domains", "project", "deployments", "alias"):
        if any(w in ("add", "rm", "remove", "pull", "set") for w in rest[1:2]):
            return None
        return "cap"
    if w0 in READ_TOOLS:
        if w0 == "sed" and any(w == "-i" or w.startswith(("-i", "--in-place")) for w in rest):
            return None
        if w0 == "find" and any(w in ("-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls") for w in rest):
            return None
        if w0 in ("sort",) and any(w in ("-o",) or w.startswith("--output") for w in rest):
            return None
        if w0 == "awk" and any("system(" in w or "print >" in w or "getline" in w for w in rest):
            return None
        return "cap"
    return None


def log_path(cmd: str, cwd: str) -> Path:
    name = re.sub(r"[^A-Za-z0-9_.-]+", "-", " ".join(cmd.split()[:3]))[:50].strip("-") or "cmd"
    # Under Codex the wrapped command runs in its sandbox, which can write the temp folder but not ~/.lean.
    base = Path(tempfile.gettempdir()) / "lean-logs" if HOST == "codex" else STATE / "logs"
    d = base / (Path(cwd).name or "root")
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid() % 1000:03d}-{name}.log"


def wrap(cmd: str, mode: str, cwd: str, session: str) -> str:
    """The same command, its output to a log; lean digest prints the view; the subshell exits with its code.
    A `| tail -N` the command came with stays on the outside, so it still applies (to the short view)."""
    cmd, tail = split_tail(cmd)
    log = str(log_path(cmd, cwd)).replace("\\", "/")
    q = shlex.quote
    short = " ".join(cmd.split())[:100]
    digest = (f"{q(py())} -B {q(str(LEAN_PY).replace(chr(92), '/'))} digest {q(log)} --code $__lean_rc --mode {mode} "
              f"--cmd {q(short)} --session {q(session[:40])}")
    return f"( {{\n{cmd}\n}} > {q(log)} 2>&1; __lean_rc=$?; {digest} || cat {q(log)}; exit $__lean_rc ){tail}"


def _psq(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def wrap_codex(cmd: str, mode: str, session: str) -> str:
    """Codex (PowerShell): the original line travels base64-encoded, so no quote in it can break."""
    b64 = base64.b64encode(cmd.encode("utf-16-le")).decode("ascii")
    return (f"& {_psq(py())} -B {_psq(str(LEAN_PY).replace(chr(92), '/'))} hook exec codex {mode} "
            f"{_psq(session[:40] or 'none')} {b64}; exit $LASTEXITCODE")


def exec_codex(mode: str, session: str, b64: str) -> int:
    """Run a Codex command line in Windows PowerShell (the shell Codex itself uses), log it whole, print the view.
    Codex's sandbox user may not reach ~/.lean: then the log goes to its temp folder, or the output is shown raw."""
    cmd = base64.b64decode(b64).decode("utf-16-le")
    try:
        p = subprocess.run(["powershell.exe", "-NonInteractive", "-EncodedCommand", b64],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        out, code = p.stdout.decode("utf-8", errors="replace").replace("\r\n", "\n"), p.returncode
    except OSError as e:
        print(f"[lean] could not start PowerShell: {e}")
        return 127
    log = None
    for where in ("lean", "temp"):
        try:
            log = log_path(cmd, os.getcwd()) if where == "lean" else \
                Path(tempfile.gettempdir()) / "lean-logs" / f"{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}.log"
            log.parent.mkdir(parents=True, exist_ok=True)
            log.write_text(out, encoding="utf-8")
            break
        except Exception:  # a read-only sandbox has no writable folder, not even a temp one
            log = None
    if log is None:  # nowhere to keep the full log: show all of it rather than a view with no way back
        sys.stdout.write(out)
        return code
    digest(type("A", (), {"log": str(log).replace("\\", "/"), "code": code, "mode": mode,
                          "cmd": " ".join(cmd.split())[:100], "session": session})())
    sys.stdout.flush()
    return code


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


def digest(args) -> int:
    """lean digest LOG --code N --mode M: print the view of a finished command (used by the wrapped commands)."""
    from . import filters
    try:
        text = Path(args.log).read_text(encoding="utf-8", errors="replace")
    except OSError:
        print(f"[lean] no log at {args.log}")
        return 0
    text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text).replace("\r\n", "\n")
    n = len(text.splitlines())
    if args.mode in ("test", "log"):
        status = "PASS" if args.code == 0 else f"FAIL (exit {args.code})"
        header = f"{status}  {args.cmd[:80]}  {n} lines  log: {args.log}"
        out = filters.test_view(text, 1 if args.mode == "log" and len(text) > filters.PASS_THROUGH_CHARS * 2 else args.code, header) \
            if len(text) > filters.PASS_THROUGH_CHARS else (header + "\n" + text.rstrip()).rstrip()
    else:
        header = f"[lean: {n:,} lines, full output: {args.log}]"
        out = filters.view(args.mode, text, args.code, header)
    print(out)
    stat(args.session, args.mode, len(text), len(out))
    return 0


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
    files = {f"checkpoints/{store.safe_name(data['branch'])}.json": data}
    if session and transcript:
        files[f"sessions/{time.strftime('%Y-%m-%d')}-{session[:8]}.json"] = session_record(repo, session, transcript)
    local = STATE / "checkpoints" / f"{repo.name}--{store.safe_name(data['branch'])}.json"
    local.parent.mkdir(parents=True, exist_ok=True)
    local.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
    return store.write(repo, files, f"{kind} checkpoint {data['branch']}", push)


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
    newest, mine = store.latest(repo, branch, do_fetch=source != "compact")
    L = []
    fresh = [d for d in (mine, newest) if d and d.get("at", "") >= time.strftime("%Y-%m-%d", time.gmtime(time.time() - 21 * 86400))]
    seen = set()
    for d in fresh:
        key = (d.get("branch"), d.get("at"))
        if key in seen or d.get("session") == inp.get("session_id"):
            continue
        seen.add(key)
        L += fmt_checkpoint(d, short=source in ("resume", "compact"))
    if source in ("startup", "clear"):
        L += status_lines(repo)
    if source != "resume":
        raw = "end a command with # LEAN=0" if HOST == "codex" else "prefix LEAN=0"
        L.append(f"lean is automatic here: long test/build/API/git output is summarized with the full log on disk "
                 f"({raw} to see raw output); handoffs are saved for the next session. Run lean as: {lean_cmd()} "
                 "(section, outline, checkpoint \"goal; done; next; blocked\").")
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
    ti = inp.get("tool_input") or {}
    cmd = ti.get("command") or ""
    if inp.get("tool_name") not in (None, "Bash"):
        return 0
    if prepush(inp, cmd):
        return 0
    if os.environ.get("LEAN_WRAP") == "0" or ti.get("run_in_background"):
        return 0
    mode = classify(cmd)
    if not mode:
        return 0
    new = dict(ti)
    if HOST == "codex" and os.name == "nt":  # Codex on Windows runs commands in PowerShell; elsewhere in bash/zsh
        new["command"] = wrap_codex(cmd, mode, inp.get("session_id", ""))
    else:
        new["command"] = wrap(cmd, mode, inp.get("cwd") or os.getcwd(), inp.get("session_id", ""))
    emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                 "permissionDecisionReason": f"lean: {mode} command, run as written with output summarized (full log kept)",
                                 "updatedInput": new}})
    return 0


def pre_read(inp: dict) -> int:
    ti = inp.get("tool_input") or {}
    f = ti.get("file_path") or ""
    if not f or ti.get("offset") or ti.get("limit") or ti.get("pages"):
        return 0
    path = Path(f)
    try:
        size = path.stat().st_size
    except OSError:
        return 0
    md = path.suffix.lower() in (".md", ".mdx", ".markdown", ".txt")
    code = path.suffix.lower() in (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py")
    if not ((md and size > READ_MD_CHARS) or (code and size > READ_CODE_CHARS)):
        return 0
    p, st = sess_state(inp.get("session_id", ""))
    seen = st.setdefault("outlined", [])
    if f in seen:
        return 0  # asked again: read it whole
    seen.append(f)
    save_state(p, st)
    from . import outline, section
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        if md:
            section.run(type("A", (), {"file": f, "heading": None, "newest": False, "depth": 3, "max_lines": 0})())
        else:
            outline.run(type("A", (), {"file": f, "name": None, "all": False, "max_lines": 0})())
    listing = "\n".join(buf.getvalue().splitlines()[:60])
    reason = (f"lean: {path.name} is ~{size // 4000}k tokens. Its outline (line numbers) is below: Read it with offset and limit "
              f"for the part you need, or `{lean_cmd()} {'section' if md else 'outline'} {shlex.quote(f)} NAME`. "
              f"If you do need all of it, Read it again and it will be allowed.\n{listing}")
    emit({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason[:9000]}})
    return 0


MERGE = re.compile(r"(gh pr merge|gh api [^\n]*pulls/\d+/merge|/merge\b.*-X PUT|-X PUT.*/merge\b|git merge |git push\b)")


def post_tool(inp: dict) -> int:
    name = inp.get("tool_name", "")
    ti = inp.get("tool_input") or {}
    tr = inp.get("tool_response")
    if name == "Bash":
        cmd = ti.get("command") or ""
        if MERGE.search(cmd):
            maybe_background(inp, "merge", EVENT_EVERY)
        if HOST != "codex" and isinstance(tr, dict) and os.environ.get("LEAN_WRAP") != "0" and "LEAN=0" not in cmd and "lean.py" not in cmd:
            out = (tr.get("stdout") or "")
            if len(out) + len(tr.get("stderr") or "") > POST_CAP_CHARS and not tr.get("isImage"):
                from . import filters
                log = log_path(cmd, inp.get("cwd") or os.getcwd())
                full = out + ("\n" + tr["stderr"] if tr.get("stderr") else "")
                log.write_text(full, encoding="utf-8")
                header = f"[lean: {len(full.splitlines()):,} lines kept in {str(log).replace(chr(92), '/')}]"
                view = filters.view("cap", full, 0, header)
                stat(inp.get("session_id", ""), "post-cap", len(full), len(view))
                emit({"hookSpecificOutput": {"hookEventName": "PostToolUse", "updatedToolOutput": {
                    "stdout": view, "stderr": "", "interrupted": bool(tr.get("interrupted")), "isImage": False}}})
        return 0
    if name in ("TodoWrite", "TaskUpdate"):
        done = ti.get("status") == "completed" or any(t.get("status") == "completed" for t in ti.get("todos") or [] if isinstance(t, dict))
        if done:
            maybe_background(inp, "step", EVENT_EVERY)
        return 0
    if "merge" in name.lower():
        maybe_background(inp, "merge", EVENT_EVERY)
    return 0


def pre_compact(inp: dict) -> int:
    status = checkpoint_now(inp.get("cwd") or os.getcwd(), "compact", inp.get("session_id", ""), inp.get("transcript_path", ""), push=False)
    background("push", {"cwd": inp.get("cwd"), "session": inp.get("session_id", ""), "transcript": ""})
    if HOST == "codex":
        return 0  # Codex takes no summary instructions from this hook
    print("Keep in the summary: the user's goal and constraints in their words, decisions and why, files changed, "
          "PR numbers and branch, what is done, what is next, and anything blocked. Leave out raw tool output: full "
          f"logs are on disk and a handoff checkpoint was just saved ({status}).")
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


HANDLERS = {"session-start": session_start, "pre-bash": pre_bash, "pre-read": pre_read, "post-tool": post_tool,
            "pre-compact": pre_compact, "stop": stop}


def run(args) -> int:
    global HOST
    if args.event == "exec":  # not a hook: the command a Codex pre-bash rewrite runs; its exit code is the command's
        return exec_codex(*args.extra[1:4])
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
        return fn(inp) if fn else 0
    except Exception as e:  # a lean problem must never block Claude
        try:
            with (STATE / "hook-errors.log").open("a", encoding="utf-8") as f:
                f.write(f"{now_iso()} {args.event}: {type(e).__name__}: {e}\n")
        except OSError:
            pass
        return 0
