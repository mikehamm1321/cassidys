"""Trust lean's own Codex hooks, so they run with nobody opening /hooks: `lean codex-trust [REPO ...]`.

Codex runs a project's .codex/hooks.json only after each hook is reviewed and trusted by hash (stored as
hooks.state."<key>".trusted_hash in the user's ~/.codex/config.toml). This asks Codex itself, through
`codex app-server` (JSON-RPC on stdio), for the hooks it sees in each repo (`hooks/list`, which returns each hook's
key and current hash) and writes trust (`config/value/write`) for lean's hooks only: a hook whose command runs
lean.py, from the repo's own .codex/hooks.json. Any other hook is left for the user to review. When rollout
changes a hooks.json, its hash changes and this needs running again (the PC setup script does).
Checked with codex-cli 0.173.0 (Dec 3, 2026).
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

MARK = "lean.py"


class AppServer:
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
            self.p.wait(timeout=5)
        except Exception:
            pass


def _norm(path: str) -> str:
    """One spelling for a path, so Codex's and ours compare: long names (not RUNNER~1), no \\?\\ prefix, / and lower case."""
    path = str(path or "")
    if path.startswith("\\\\?\\"):
        path = path[4:]
    try:
        path = str(Path(path).resolve())
    except OSError:
        pass
    return path.replace("\\", "/").lower()


def lean_hooks(listing: dict, repos: list) -> list:
    roots = [_norm(r) for r in repos]
    out = []
    for c in (listing or {}).get("data") or []:
        for h in c.get("hooks") or []:
            src = _norm(h.get("sourcePath") or "")
            if (MARK in (h.get("command") or "") and h.get("source") == "project" and not h.get("isManaged")
                    and src.endswith("/.codex/hooks.json") and any(src.startswith(r + "/") for r in roots)):
                out.append(h)
    return out


def trust(repos: list, exe: str | None = None) -> tuple:
    """(trusted now, already trusted, problems). Never raises."""
    exe = exe or shutil.which("codex")
    if not exe:
        return 0, 0, ["codex is not installed (npm i -g @openai/codex)"]
    repos = [str(Path(r).resolve()) for r in repos]
    s = AppServer(exe)
    try:
        s.call("initialize", {"clientInfo": {"name": "lean", "version": "1"}})
        s.notify("initialized")
        listing = s.call("hooks/list", {"cwds": repos}) or {}
        hooks = lean_hooks(listing, repos)
        todo = {h["key"]: {"trusted_hash": h["currentHash"]} for h in hooks if h.get("trustStatus") != "trusted"}
        if todo:
            s.call("config/value/write", {"keyPath": "hooks.state", "mergeStrategy": "upsert", "value": todo})
        left = [h["key"] for h in lean_hooks(s.call("hooks/list", {"cwds": repos}), repos) if h.get("trustStatus") != "trusted"]
        missing = [r for r in repos if not (Path(r) / ".codex" / "hooks.json").exists()]
        problems = [f"still untrusted: {k}" for k in left] + [f"no .codex/hooks.json in {r}" for r in missing]
        if not hooks and not missing:  # say what Codex did see, so a mismatch can be found
            seen = [f"{h.get('source')}:{h.get('sourcePath')}" for c in (listing.get("data") or []) for h in c.get("hooks") or []]
            errs = [e for c in (listing.get("data") or []) for e in (c.get("errors") or c.get("warnings") or [])]
            problems.append(f"Codex lists no lean hook here (is each repo trusted in ~/.codex/config.toml?); "
                            f"it sees {sorted(set(seen)) or 'no hooks'}{'; ' + str(errs)[:400] if errs else ''}")
        return len(todo), len(hooks) - len(todo), problems
    except Exception as e:  # noqa: BLE001 - report, never crash a setup script
        return 0, 0, [f"{type(e).__name__}: {e}"]
    finally:
        s.close()


def run(args) -> int:
    repos = args.repos or ["."]
    new, old, problems = trust(repos, args.codex)
    print(f"lean codex-trust: {new} hook(s) trusted now, {old} already trusted, in {len(repos)} repo(s)")
    for p in problems:
        print(f"  {p}")
    return 1 if problems else 0
