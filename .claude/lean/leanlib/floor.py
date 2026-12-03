"""lean floor: what a session carries before any work (its starting context), and which parts you can change.

Measured: the first request's context size in recent transcripts (the API's own numbers).
Estimated (characters / 4): the parts that are on this machine's disk, which Claude Code lists in every session:
plugin skills, agents and commands (their descriptions), instruction files, skills, and the text lean's own
SessionStart hook adds. What is left over is Claude Code's own prompt and tools plus connector and cloud tools,
which are not on disk: they change only by turning connectors or plugins off (claude.ai settings) or by working
where fewer are loaded (a session on the PC loads no cloud-session tools).
"""
import contextlib
import io
import json
import re
from pathlib import Path

from .common import HOME, fmt_tokens


def _front(p: Path) -> str:
    try:
        t = p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    m = re.match(r"---\r?\n(.*?)\r?\n---", t, re.S)
    return m.group(1) if m else ""


def plugins() -> list:
    """Each installed plugin with the size of the descriptions Claude Code lists at the start of a session."""
    out, seen = [], set()
    for pj in (HOME / ".claude" / "plugins").rglob(".claude-plugin/plugin.json"):
        root = pj.parent.parent
        try:
            name = json.loads(pj.read_text(encoding="utf-8")).get("name") or root.name
        except (OSError, ValueError):
            continue
        if name in seen:
            continue
        seen.add(name)
        parts = [_front(f) for f in list(root.glob("skills/*/SKILL.md")) + list(root.glob("agents/*.md")) + list(root.glob("commands/*.md"))]
        hooks = []
        try:
            hooks = sorted(json.loads((root / "hooks" / "hooks.json").read_text(encoding="utf-8")).get("hooks", {}))
        except (OSError, ValueError):
            pass
        mcp = []
        try:
            mcp = sorted(json.loads((root / ".mcp.json").read_text(encoding="utf-8")).get("mcpServers", {}))
        except (OSError, ValueError):
            pass
        out.append({"name": name, "tokens": sum(map(len, parts)) // 4, "items": len(parts), "hooks": hooks, "mcp": mcp})
    return sorted(out, key=lambda p: -p["tokens"])


def instruction_files(repo: Path | None) -> list:
    files = [HOME / ".claude" / "CLAUDE.md"]
    if repo:
        files += [repo / "CLAUDE.md", repo / "CLAUDE.local.md", repo / ".claude" / "CLAUDE.md"]
        files += sorted((repo / ".claude" / "rules").glob("*.md")) if (repo / ".claude" / "rules").is_dir() else []
    out = []
    for f in files:
        try:
            out.append({"file": str(f), "tokens": len(f.read_text(encoding="utf-8", errors="replace")) // 4})
        except OSError:
            pass
    return out


def skills(repo: Path | None) -> dict:
    dirs = [HOME / ".claude" / "skills"] + ([repo / ".claude" / "skills"] if repo else [])
    n = t = 0
    for d in dirs:
        for f in d.glob("*/SKILL.md") if d.is_dir() else []:
            n += 1
            t += len(_front(f)) // 4
    return {"count": n, "tokens": t}


def lean_start_text(repo: Path | None) -> int:
    if not repo:
        return 0
    from . import hooks
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try:
            hooks.session_start({"cwd": str(repo), "source": "startup", "session_id": "floor"})
        except Exception:
            return 0
    return len(buf.getvalue()) // 4


LISTS = {"skill_listing": "skill list (names and descriptions)", "agent_listing_delta": "agent list",
         "deferred_tools_delta": "connector tool names (loaded on demand)", "mcp_instructions_delta": "connector instructions",
         "instructions": "instruction files (CLAUDE.md)", "hook_additional_context": "SessionStart hooks (lean's handoff and STATUS)",
         "cowork_memory_context": "account memory index"}


def start_parts(transcript: Path) -> dict:
    """The lists Claude Code attached before the first request (measured from the transcript, characters / 4),
    and which plugin each listed skill or agent came from."""
    parts, by_plugin = {}, {}
    try:
        lines = transcript.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return {"parts": parts, "plugins": by_plugin}
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") == "assistant":
            break
        a = d.get("attachment") if isinstance(d.get("attachment"), dict) else {}
        kind = a.get("type")
        if kind in LISTS:
            text = json.dumps(a, ensure_ascii=False)
            parts[kind] = parts.get(kind, 0) + len(text) // 4
            if kind in ("skill_listing", "agent_listing_delta"):
                for m in re.finditer(r"(?:\\n|^)- ([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+)[:( ](.*?)(?=\\n- |$)", text):
                    by_plugin[m.group(1)] = by_plugin.get(m.group(1), 0) + len(m.group(0)) // 4
    return {"parts": parts, "plugins": by_plugin}


def measured_starts(days: int = 14) -> list:
    from . import audit
    out = []
    for f in audit.transcript_files(HOME / ".claude" / "projects", days)[-40:]:
        if "subagents" in f.parts:
            continue
        s = audit.parse_session(f)
        if s["order"]:
            out.append((s["first"] or "", s["project"], s["start_context"], len(s["order"]), s["usd"],
                        s["start_context"] * audit.price(next(iter(s["models"]), ""))[2] * len(s["order"]) / 1e6, f))
    return sorted(out)[-8:]


def run(args) -> int:
    from .common import find_repo
    try:
        repo = find_repo(None)
    except SystemExit:
        repo = None
    starts = measured_starts()
    print("lean floor: what a session carries before any work, re-read on every request")
    if starts:
        print("Measured (first request of recent sessions):")
        for when, proj, ctx, n, usd, fl, _ in starts:
            share = f", {fl / usd:.0%} of its ${usd:.2f}" if usd else ""
            print(f"  {when[:16].replace('T', ' '):16} {proj[:20]:20} start {fmt_tokens(ctx):>7}  x {n:>4} requests{share}")
    main = max(starts, key=lambda x: (x[3] >= 10, x[0])) if starts else None
    if main:
        sp = start_parts(main[6])
        print(f"Parts of the {main[1]} session's start ({fmt_tokens(main[2])}), measured from its transcript:")
        listed = 0
        for k, v in sorted(sp["parts"].items(), key=lambda kv: -kv[1]):
            print(f"  {fmt_tokens(v):>7}  {LISTS[k]}")
            listed += v
        print(f"  {fmt_tokens(max(0, main[2] - listed)):>7}  the rest: Claude Code's prompt and the tool definitions loaded in full "
              "(built-in tools, cloud-session tools, connector tools that are not deferred)")
        if sp["plugins"]:
            print("  of the skill and agent lists, by plugin: " + ", ".join(
                f"{k} {fmt_tokens(v)}" for k, v in sorted(sp["plugins"].items(), key=lambda kv: -kv[1])[:10]))
    ps = plugins()
    known = 0
    if ps:
        print("Plugins (descriptions listed in every session; turn off unused ones in claude.ai settings, or /plugin on a PC):")
        for p in ps:
            extra = (f"  hooks: {', '.join(p['hooks'])}" if p["hooks"] else "") + (f"  MCP: {', '.join(p['mcp'])}" if p["mcp"] else "")
            print(f"  ~{fmt_tokens(p['tokens']):>6}  {p['name']:38} {p['items']:>3} skills/agents/commands{extra}")
            known += p["tokens"]
    instr = instruction_files(repo)
    if instr:
        print("Instruction files:")
        for i in instr:
            print(f"  ~{fmt_tokens(i['tokens']):>6}  {i['file']}")
            known += i["tokens"]
    sk = skills(repo)
    if sk["count"]:
        print(f"Skills on disk: {sk['count']}, ~{fmt_tokens(sk['tokens'])} of descriptions")
        known += sk["tokens"]
    lt = lean_start_text(repo)
    if lt:
        print(f"lean's own SessionStart text (handoff + STATUS): ~{fmt_tokens(lt)}")
        known += lt
    print("Estimates are characters / 4. A repo's settings cannot turn off account plugins (measured Dec 3, 2026).")
    return 0
