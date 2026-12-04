"""lean's Codex hooks: what rollout writes to .codex/hooks.json, and `lean codex-trust REPO...`, run by hand.

Codex runs a project's .codex/hooks.json only after each hook is reviewed and trusted by hash (`/hooks`, stored as
hooks.state."<key>".trusted_hash in ~/.codex/config.toml). `lean codex-trust` does that review for lean's own hooks
and nothing else:
 - The repo's .codex/hooks.json must hold exactly lean's five entries, each with the exact command, matcher and
   timeout below (the ones rollout writes for that repo). Anything else in the file, or any other project hook
   Codex reports for the repo (from .codex/config.toml, say), and the repo is refused: nothing in it is trusted.
 - Only those exact commands are trusted, through Codex's own API (`codex app-server`: hooks/list gives each hook's
   key and current hash; config/value/write stores the trust).
 - It runs only when a person runs it. Nothing calls it: not rollout, not the hooks, not the setup script. When
   hooks.json changes, Codex asks again in /hooks until someone reviews it or runs this again by hand.
Checked with codex-cli 0.173.0 (Dec 3, 2026).
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

# (event, matcher, handler, timeout). Codex has no Read tool, and PostToolUse cannot replace output, so only the
# merge checkpoint uses it. tools/rollout.py writes these; codex-trust accepts exactly these.
EVENTS = [
    ("SessionStart", None, "session-start", 30),
    ("PreToolUse", "Bash", "pre-bash", 10),
    ("PostToolUse", "Bash", "post-tool", 15),
    ("PreCompact", None, "pre-compact", 60),
    ("Stop", None, "stop", 15),
]
RELS = [".claude/lean/lean.py", "tools/skills/lean/scripts/lean.py"]  # a hub's copy; claude-home's source


def command(rel: str, handler: str) -> str:
    # Codex runs hooks without Claude's $CLAUDE_PROJECT_DIR and on Windows not through bash: python finds the repo root.
    return (f"python -B -c \"import runpy,subprocess,sys;sys.argv=['lean.py','hook','{handler}','codex'];"
            f"runpy.run_path(subprocess.check_output(['git','rev-parse','--show-toplevel'],text=True).strip()"
            f"+'/{rel}',run_name='__main__')\"")


def entry(rel: str, event: tuple) -> dict:
    _, matcher, handler, timeout = event
    e = {"hooks": [{"type": "command", "command": command(rel, handler), "timeout": timeout}]}
    return {"matcher": matcher, **e} if matcher else e


def expected(repo: Path):
    """lean's exact hooks.json for this repo, or None when lean is not in it."""
    rel = next((r for r in RELS if (repo / r).is_file()), None)
    if rel is None:
        return None
    return {"hooks": {ev[0]: [entry(rel, ev)] for ev in EVENTS}}


def check_file(repo: Path):
    """(lean's exact commands by event, None) when .codex/hooks.json holds exactly lean's hooks; (None, why) if not."""
    want = expected(repo)
    if want is None:
        return None, "lean is not in this repo (.claude/lean/lean.py)"
    f = repo / ".codex" / "hooks.json"
    if not f.is_file():
        return None, "no .codex/hooks.json (run tools/rollout.py)"
    try:
        have = json.loads(f.read_text(encoding="utf-8-sig"))
    except ValueError as e:
        return None, f".codex/hooks.json is not valid JSON ({e})"
    if have != want:
        extra = sorted(set((have.get("hooks") or {}) if isinstance(have, dict) else {}) ^ set(want["hooks"]))
        return None, (".codex/hooks.json holds something other than lean's exact hooks"
                      + (f" (events differ: {', '.join(extra)})" if extra else "") + "; review it in Codex's /hooks")
    return {ev: e[0]["hooks"][0]["command"] for ev, e in want["hooks"].items()}, None


def _norm(path) -> str:
    """One spelling for a path, so Codex's and ours compare: long names (not RUNNER~1), no \\\\?\\ prefix."""
    path = str(path or "")
    if path.startswith("\\\\?\\"):
        path = path[4:]
    try:
        path = str(Path(path).resolve())
    except OSError:
        pass
    return path.replace("\\", "/").lower()


def _event(name: str) -> str:
    return (name or "")[:1].upper() + (name or "")[1:]  # hooks/list says preToolUse; hooks.json says PreToolUse


class AppServer:
    """JSON-RPC over stdio to `codex app-server`."""

    def __init__(self, exe: str):
        self.p = subprocess.Popen([exe, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, encoding="utf-8")
        self.n = 0

    def call(self, method: str, params: dict):
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}) + "\n")
        self.p.stdin.flush()
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError("codex app-server stopped")
            try:
                m = json.loads(line)
            except ValueError:
                continue
            if m.get("id") == self.n and "method" not in m:
                if "error" in m:
                    raise RuntimeError(f"{method}: {m['error']}")
                return m.get("result")

    def notify(self, method: str) -> None:
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": method}) + "\n")
        self.p.stdin.flush()

    def close(self) -> None:
        try:
            self.p.stdin.close()
            if os.name == "nt":  # codex.cmd starts node, which starts codex.exe: end the whole tree
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.p.pid)], capture_output=True)
            else:
                self.p.terminate()
            self.p.wait(timeout=10)
        except Exception:  # noqa: BLE001
            pass


def review(repo: Path, listing: dict, commands: dict):
    """From Codex's hooks/list for this repo: (lean's hooks, None), or (None, why) when Codex reports any project
    hook for the repo that is not one of lean's exact commands from its .codex/hooks.json."""
    src = _norm(repo / ".codex" / "hooks.json")
    root = _norm(repo)
    ours, foreign = [], []
    for c in (listing or {}).get("data") or []:
        for h in c.get("hooks") or []:
            if h.get("source") != "project":
                continue  # user, managed and plugin hooks are not this repo's to vouch for
            path = _norm(h.get("sourcePath"))
            if not (path == root or path.startswith(root + "/")):
                continue
            ev = _event(h.get("eventName"))
            if path == src and not h.get("isManaged") and commands.get(ev) == h.get("command"):
                ours.append(h)
            else:
                foreign.append(f"{ev} from {h.get('sourcePath')}: {str(h.get('command'))[:80]}")
    if foreign:
        return None, "Codex reports other project hooks here: " + "; ".join(foreign[:5])
    if len(ours) != len(commands):
        return None, f"Codex lists {len(ours)} of lean's {len(commands)} hooks here (is the repo trusted in ~/.codex/config.toml?)"
    return ours, None


def trust(repos: list, exe=None):
    """(trusted now, already trusted, problems). Never raises. A refused repo gets no trust at all."""
    exe = exe or shutil.which("codex")
    if not exe:
        return 0, 0, ["codex is not installed (npm install -g @openai/codex)"]
    new = old = 0
    problems = []
    checked = []
    for r in repos:
        repo = Path(r).resolve()
        commands, why = check_file(repo)
        if why:
            problems.append(f"{repo}: refused: {why}")
        else:
            checked.append((repo, commands))
    if not checked:
        return 0, 0, problems
    s = AppServer(exe)
    try:
        s.call("initialize", {"clientInfo": {"name": "lean", "version": "1"}})
        s.notify("initialized")
        for repo, commands in checked:
            hooks, why = review(repo, s.call("hooks/list", {"cwds": [str(repo)]}), commands)
            if why:
                problems.append(f"{repo}: refused: {why}")
                continue
            todo = {h["key"]: {"trusted_hash": h["currentHash"]} for h in hooks if h.get("trustStatus") != "trusted"}
            if todo:
                s.call("config/value/write", {"keyPath": "hooks.state", "mergeStrategy": "upsert", "value": todo})
            hooks, why = review(repo, s.call("hooks/list", {"cwds": [str(repo)]}), commands)
            left = [h["key"] for h in hooks or [] if h.get("trustStatus") != "trusted"]
            if why or left:
                problems.append(f"{repo}: still untrusted: {why or ', '.join(left)}")
            new += len(todo)
            old += len(commands) - len(todo)
        return new, old, problems
    except Exception as e:  # noqa: BLE001 - report, never crash
        return new, old, problems + [f"{type(e).__name__}: {e}"]
    finally:
        s.close()


def run(args) -> int:
    repos = args.repos or ["."]
    new, old, problems = trust(repos, args.codex)
    print(f"lean codex-trust: {new} hook(s) trusted now, {old} already trusted, in {len(repos)} repo(s)")
    for p in problems:
        print(f"  {p}")
    return 1 if problems else 0
