"""lean audit: measure where Claude Code tokens go, from the transcripts Claude Code already writes.

Measured: input, cache write, cache read and output tokens per request (the API's own usage numbers).
Estimated: the size of each tool result (characters / 4) and how many later requests re-read it
("carried": a result stays in context until the session ends or is compacted, so this over-counts
sessions that were compacted).
"""
import json
import re
import time
from collections import Counter, defaultdict
from pathlib import Path

from .common import HOME, fmt_tokens, tokens

BIG_RESULT_CHARS = 20_000
# An instruction file (CLAUDE.md, AGENTS.md) loaded into a session costs its size on every later request.
INSTRUCTIONS = re.compile(r"Contents of (\S+?(?:CLAUDE|AGENTS)\.md)")
INSTRUCTION_BUDGET_TOKENS = 5_000
# A shell command that prints a source file (or a big slice of one): `lean outline` reads just the part needed.
DUMP = re.compile(r"(^|&&\s*|;\s*)(cat|sed -n|head|tail)\b[^|]*\.(ts|tsx|js|jsx|mjs|py|go|rs|java|cs|rb|php|swift|kt)\b")
DUMP_TOKENS = 2_000
NOISY_WORDS = ("test", "build", "check", "lint", "tsc", "pytest", "vitest", "playwright", "npm", "pnpm", "next", "cargo")


KIND_ORDER = ["shell read", "shell search", "git", "deploy", "API", "tests and builds", "other shell", "file reads",
              "search tools", "images", "subagents", "web", "MCP", "other tools"]
DEPLOY = {"vercel", "netlify", "fly", "flyctl", "supabase", "wrangler", "railway", "render", "docker", "kubectl", "heroku"}
SHELL_READ = {"cat", "head", "tail", "sed", "awk", "nl", "less", "wc", "ls", "tree", "find", "stat", "file", "jq", "du",
              "sort", "uniq", "cut", "diff", "column", "realpath", "pwd", "echo", "printf", "xxd", "od"}
SHELL_SEARCH = {"grep", "egrep", "fgrep", "rg", "ag", "ack"}


def bash_kind(cmd: str) -> str:
    from .hooks import classify
    s = re.sub(r"^(\s*cd\s+\S+\s*&&\s*)+", "", cmd or "").strip()
    s = re.sub(r"^([A-Za-z_][A-Za-z0-9_]*=\S*\s+)+", "", s)
    words = s.split()
    w0 = words[0].rsplit("/", 1)[-1] if words else ""
    w1 = words[1] if len(words) > 1 else ""
    if "lean.py" in s or w0 == "lean":
        return "other shell"
    if classify(cmd) in ("test", "log") and w0 != "gh":
        return "tests and builds"
    if w0 == "git" and w1 == "grep":
        return "shell search"
    if w0 == "git":
        return "git"
    if w0 in DEPLOY or (w0 == "gh" and w1 in ("run", "workflow", "release")):
        return "deploy"
    if w0 in ("curl", "wget", "http", "https") or w0 == "gh":
        return "API"
    if w0 in SHELL_SEARCH:
        return "shell search"
    if w0 in SHELL_READ:
        return "shell read"
    if w0 in ("npm", "npx", "pnpm", "yarn", "bun", "node", "python", "python3", "tsc", "make", "cargo", "go", "pytest", "vitest"):
        return "tests and builds" if classify(cmd) else "other shell"
    return "other shell"


def kind_of(name: str, inp, content) -> str:
    if isinstance(content, list) and any(isinstance(c, dict) and c.get("type") == "image" for c in content):
        return "images"
    if name == "Bash":
        return bash_kind((inp or {}).get("command", "") if isinstance(inp, dict) else "")
    if name in ("Read", "NotebookRead"):
        return "file reads"
    if name in ("Grep", "Glob"):
        return "search tools"
    if name in ("Agent", "Task"):
        return "subagents"
    if name in ("WebFetch", "WebSearch"):
        return "web"
    if name.startswith("mcp__"):
        return "MCP"
    return "other tools"


def by_kind(sessions: list) -> dict:
    out = {}
    for s in sessions:
        for r in s["results"]:
            k = out.setdefault(r.get("kind", "other tools"), {"calls": 0, "tokens": 0, "carried": 0})
            k["calls"] += 1; k["tokens"] += r.get("tokens", tokens(r["chars"])); k["carried"] += r.get("carried", 0)
    return out


def simulate(sessions: list) -> dict:
    """Replay the hooks on recorded results: what each Bash result would cost with lean's filters, and how
    many whole reads of long files the Read hook would have turned into an outline first."""
    from . import filters, hooks
    out = {}
    for s in sessions:
        for r in s["results"]:
            if r["tool"] != "Bash" or "text" not in r:
                continue
            mode = hooks.classify(r["cmd"])
            k = out.setdefault(r["kind"], {"calls": 0, "before": 0, "after": 0, "filtered": 0})
            k["calls"] += 1
            k["before"] += tokens(r["chars"])
            if mode:
                header = "PASS x  N lines  log: ~/.lean/logs/x.log" if mode in ("test", "log") else "[lean: N lines, full output: ~/.lean/logs/x.log]"
                view = (filters.test_view(r["text"], 1 if r["error"] else 0, header) if mode in ("test", "log") and len(r["text"]) > filters.PASS_THROUGH_CHARS
                        else filters.view(mode, r["text"], 1 if r["error"] else 0, header))
                after = min(tokens(len(view)), tokens(r["chars"]))
                k["filtered"] += 1
            elif r["chars"] > hooks.POST_CAP_CHARS:
                after = tokens(len(filters.cap_view(r["text"], "[lean: N lines kept in ~/.lean/logs/x.log]")))
                k["filtered"] += 1
            else:
                after = tokens(r["chars"])
            k["after"] += after
    return out


def kinds_report(sessions: list, sim: dict | None = None) -> list:
    bk = by_kind(sessions)
    total = sum(v["tokens"] for v in bk.values()) or 1
    L = ["Tool output by kind (tokens Claude read; carried = re-read by later turns):",
         f"  {'kind':18} {'calls':>5} {'tokens':>8} {'share':>6} {'carried':>8}" + (f" {'with lean':>9} {'saved':>6}" if sim else "")]
    for k in sorted(bk, key=lambda k: -bk[k]["tokens"]):
        v = bk[k]
        line = f"  {k:18} {v['calls']:>5} {fmt_tokens(v['tokens']):>8} {v['tokens'] / total:>6.0%} {fmt_tokens(v['carried']):>8}"
        if sim and k in sim:
            m = sim[k]
            saved = 1 - m["after"] / m["before"] if m["before"] else 0
            line += f" {fmt_tokens(v['tokens'] - m['before'] + m['after']):>9} {saved:>6.0%}"
        L.append(line)
    tot = f"  {'total':18} {sum(v['calls'] for v in bk.values()):>5} {fmt_tokens(total):>8}"
    if sim:
        b = sum(m["before"] for m in sim.values()); a = sum(m["after"] for m in sim.values())
        tot += f" {'':>6} {'':>8} {fmt_tokens(total - b + a):>9} {(b - a) / total:>6.0%}"
    L.append(tot)
    return L


def length_report(sessions: list) -> list:
    L = ["Session length (the cost that grows: every request re-reads the whole context):"]
    for s in sorted([x for x in sessions if x["order"] and not x["sidechain"]], key=lambda x: -x["effective"])[:6]:
        cr = s["totals"]["cache_read_input_tokens"]
        L.append(f"  {s['project'][:22]:22} {len(s['order']):>5} requests, max context {fmt_tokens(s['max_context'])}, "
                 f"{s['compactions']} compactions, re-read {fmt_tokens(cr)}, effective {fmt_tokens(s['effective'])}")
    return L


def transcript_files(base: Path, days: int | None):
    if not base.is_dir():
        return []
    cutoff = time.time() - days * 86400 if days else 0
    return sorted(p for p in base.rglob("*.jsonl") if p.stat().st_mtime >= cutoff)


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, dict):
                if c.get("type") == "text":
                    parts.append(c.get("text", ""))
                elif c.get("type") == "image":
                    parts.append("x" * 6000)  # an image costs roughly 1.5k tokens
        return "".join(parts)
    return ""


def _describe(name: str, inp: dict) -> str:
    if not isinstance(inp, dict):
        return ""
    for key in ("file_path", "command", "pattern", "query", "url", "path", "description"):
        if inp.get(key):
            return str(inp[key]).replace("\n", " ")[:90]
    return ""


def family(model: str) -> str:
    m = (model or "").lower()
    for f in ("fable", "opus", "sonnet", "haiku"):
        if f in m:
            return f
    return "other"


def effective_tokens(u: dict) -> float:
    """Input-token equivalents: input x1, cache write x1.25 (5m) or x2 (1h), cache read x0.1, output x5."""
    cc = u.get("cache_creation") if isinstance(u.get("cache_creation"), dict) else None
    total_cw = int(u.get("cache_creation_input_tokens") or 0)
    if cc and ("ephemeral_5m_input_tokens" in cc or "ephemeral_1h_input_tokens" in cc):
        w5 = int(cc.get("ephemeral_5m_input_tokens") or 0)
        w1 = int(cc.get("ephemeral_1h_input_tokens") or 0)
        write = w5 * 1.25 + w1 * 2 + max(0, total_cw - w5 - w1) * 1.25
    else:
        write = total_cw * 1.25
    return (int(u.get("input_tokens") or 0) + write + int(u.get("cache_read_input_tokens") or 0) * 0.1
            + int(u.get("output_tokens") or 0) * 5)


def _user_text(msg) -> str:
    c = msg.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        for b in c:
            if isinstance(b, dict) and b.get("type") == "text":
                return b.get("text", "")
    return ""


def _texts(obj):
    """Every string inside a transcript entry (instruction files arrive in user turns and attachments)."""
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from _texts(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from _texts(v)


def _instructions(entry: dict, into: dict) -> None:
    """Count each instruction file loaded in this entry, with its size (the text up to the next file or the end)."""
    for text in _texts(entry):
        hits = list(INSTRUCTIONS.finditer(text))
        for k, m in enumerate(hits):
            end = hits[k + 1].start() if k + 1 < len(hits) else len(text)
            seg = text[m.end():end]
            cut = seg.find("</system-reminder>")
            size = tokens(len(seg if cut < 0 else seg[:cut]))
            f = into.setdefault(m.group(1), {"loads": 0, "tokens": 0})
            f["loads"] += 1
            f["tokens"] = max(f["tokens"], size)


def parse_session(path: Path, keep_text: bool = False) -> dict:
    s = {"file": str(path), "project": path.parent.name, "sidechain": "subagents" in path.parts,
         "requests": {}, "order": [], "models": Counter(), "results": [], "reads": Counter(),
         "first": None, "last": None, "first_user": "", "families": Counter(), "instructions": {}, "compactions": 0}
    tool_uses = {}
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return s
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        ts = d.get("timestamp")
        if ts:
            s["first"] = s["first"] or ts
            s["last"] = ts
        if d.get("cwd") and s["project"] == path.parent.name:
            s["project"] = Path(d["cwd"]).name or d["cwd"]
        msg = d.get("message") or {}
        if d.get("isCompactSummary") or (d.get("type") == "system" and d.get("subtype") == "compact_boundary"):
            s["compactions"] += 1
        if "Contents of " in line:
            _instructions(d, s["instructions"])
        if d.get("type") == "assistant":
            rid = d.get("requestId") or d.get("uuid")
            u = msg.get("usage")
            if u and rid not in s["requests"]:
                s["requests"][rid] = {k: int(u.get(k) or 0) for k in
                                      ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")}
                s["order"].append(rid)
                eff = effective_tokens(u)
                s["requests"][rid]["effective"] = eff
                s["families"][family(msg.get("model") or d.get("requestedModel"))] += eff
                s["models"][msg.get("model") or d.get("requestedModel") or "?"] += s["requests"][rid]["output_tokens"]
            for c in msg.get("content") or []:
                if isinstance(c, dict) and c.get("type") == "tool_use":
                    inp = c.get("input") or {}
                    tool_uses[c.get("id")] = (c.get("name", "?"), _describe(c.get("name", ""), inp), inp)
                    if c.get("name") == "Read" and isinstance(inp, dict) and inp.get("file_path"):
                        s["reads"][inp["file_path"]] += 1
        elif d.get("type") == "user" and not s["first_user"] and _user_text(msg).strip():
            s["first_user"] = " ".join(_user_text(msg).split())[:80]
        if d.get("type") == "user" and isinstance(msg.get("content"), list):
            for c in msg["content"]:
                if isinstance(c, dict) and c.get("type") == "tool_result":
                    name, desc, inp = tool_uses.get(c.get("tool_use_id"), ("?", "", {}))
                    text = _result_text(c.get("content"))
                    r = {"tool": name, "what": desc, "chars": len(text), "at": len(s["order"]),
                         "kind": kind_of(name, inp, c.get("content")), "error": bool(c.get("is_error"))}
                    if keep_text:
                        r["text"], r["cmd"] = text, (inp.get("command") if isinstance(inp, dict) else "") or ""
                    s["results"].append(r)
    n = len(s["order"])
    for r in s["results"]:
        r["tokens"] = tokens(r["chars"])
        r["carried"] = r["tokens"] * max(0, n - r["at"])
    if s["order"]:
        f = s["requests"][s["order"][0]]
        s["start_context"] = f["input_tokens"] + f["cache_creation_input_tokens"] + f["cache_read_input_tokens"]
    else:
        s["start_context"] = 0
    s["effective"] = int(round(sum(r["effective"] for r in s["requests"].values())))
    s["families"] = {k: int(round(v)) for k, v in s["families"].items()}
    s["max_context"] = max((r["input_tokens"] + r["cache_creation_input_tokens"] + r["cache_read_input_tokens"]
                            for r in s["requests"].values()), default=0)
    s["totals"] = {k: sum(r[k] for r in s["requests"].values()) for k in
                   ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")}
    return s


def summarize(sessions: list, top: int = 8) -> dict:
    main = [s for s in sessions if s["order"] and not s["sidechain"]]
    allreq = [s for s in sessions if s["order"]]
    by_proj = defaultdict(lambda: {"sessions": 0, "requests": 0, "start": [], "in": 0, "cw": 0, "cr": 0, "out": 0})
    for s in allreq:
        p = by_proj[s["project"]]
        if not s["sidechain"]:
            p["sessions"] += 1
            p["start"].append(s["start_context"])
        p["requests"] += len(s["order"])
        t = s["totals"]
        p["in"] += t["input_tokens"]; p["cw"] += t["cache_creation_input_tokens"]
        p["cr"] += t["cache_read_input_tokens"]; p["out"] += t["output_tokens"]
    by_tool = defaultdict(lambda: {"calls": 0, "tokens": 0, "carried": 0})
    results = []
    for s in allreq:
        for r in s["results"]:
            b = by_tool[r["tool"]]
            b["calls"] += 1; b["tokens"] += r["tokens"]; b["carried"] += r["carried"]
            results.append({**{k: v for k, v in r.items() if k not in ("text", "cmd")}, "project": s["project"]})
    results.sort(key=lambda r: r["carried"], reverse=True)
    rereads = Counter()
    for s in allreq:
        for f, n in s["reads"].items():
            if n > 1:
                rereads[f] += n - 1
    models = Counter()
    for s in allreq:
        models.update(s["models"])
    instr = {}
    for s in allreq:
        for f, v in s["instructions"].items():
            i = instr.setdefault(f, {"loads": 0, "tokens": 0, "sessions": 0})
            i["loads"] += v["loads"]; i["sessions"] += 1; i["tokens"] = max(i["tokens"], v["tokens"])
    dumps = [r for r in results if r["tool"] == "Bash" and r["tokens"] >= DUMP_TOKENS and DUMP.search(r["what"])]
    starts = [s["start_context"] for s in main]
    helpers = [s for s in allreq if s["sidechain"]]
    lead_eff = sum(s["effective"] for s in main)
    help_eff = sum(s["effective"] for s in helpers)
    total_eff = lead_eff + help_eff
    fams = Counter()
    for s in allreq:
        fams.update(s["families"])
    opus_helpers = [{"project": s["project"], "file": s["file"], "effective": s["effective"], "asked": s["first_user"]}
                    for s in helpers if s["families"].get("opus") or s["families"].get("fable")]  # top tier
    return {
        "effective": {"total": total_eff, "lead": lead_eff, "helpers": help_eff,
                      "lead_share": lead_eff / total_eff if total_eff else 0, "helpers_share": help_eff / total_eff if total_eff else 0},
        "families": {k: {"effective": v, "share": v / total_eff if total_eff else 0} for k, v in fams.most_common()},
        "max_context": max((s["max_context"] for s in allreq), default=0),
        "lead_over_200k": sum(1 for s in main if s["max_context"] > 200_000),
        "opus_helpers": opus_helpers,
        "opus_helper_effective": sum(h["effective"] for h in opus_helpers),
        "sessions": len(main), "subagent_runs": len(allreq) - len(main),
        "first": min((s["first"] for s in allreq if s["first"]), default=None),
        "last": max((s["last"] for s in allreq if s["last"]), default=None),
        "projects": dict(by_proj), "tools": dict(by_tool), "top_results": results[:top],
        "rereads": rereads.most_common(top), "models": dict(models),
        "start_avg": sum(starts) // len(starts) if starts else 0, "start_max": max(starts, default=0),
        "big_results": [r for r in results if r["chars"] >= BIG_RESULT_CHARS],
        "instructions": dict(sorted(instr.items(), key=lambda kv: -kv[1]["tokens"])),
        "file_dumps": {"count": len(dumps), "tokens": sum(r["tokens"] for r in dumps), "carried": sum(r["carried"] for r in dumps)},
    }


def suggestions(sm: dict) -> list:
    out = []
    if sm["start_avg"] > 60_000:
        out.append(f"Sessions start at {fmt_tokens(sm['start_avg'])} tokens on average before any work. Turn off connectors and "
                   "plugins you do not use for coding, and open only the repo the task needs.")
    for f, v in (sm.get("instructions") or {}).items():
        if v["tokens"] > INSTRUCTION_BUDGET_TOKENS:
            out.append(f"{f} is ~{fmt_tokens(v['tokens'])} tokens and was loaded {v['loads']} time{'s' if v['loads'] != 1 else ''} in {v['sessions']} session{'s' if v['sessions'] != 1 else ''}; every "
                       f"request after it pays for it again. Keep it to the rules a session needs (under {fmt_tokens(INSTRUCTION_BUDGET_TOKENS)}) "
                       "and move history and long descriptions to docs/ that a session reads only when the task needs them.")
    d = sm.get("file_dumps") or {}
    if d.get("count"):
        out.append(f"{d['count']} shell commands printed {fmt_tokens(d['tokens'])} tokens of source files (re-read {fmt_tokens(d['carried'])} later). "
                   "Use `lean outline FILE` for the shape, then `lean outline FILE NAME` for the one declaration needed.")
    big_md = [r for r in sm["big_results"] if r["tool"] == "Read" and r["what"].lower().endswith(".md")]
    if big_md:
        out.append(f"{len(big_md)} whole reads of large Markdown files. Use `lean section FILE HEADING` (or --newest) instead.")
    noisy = [r for r in sm["big_results"] if r["tool"] == "Bash" and any(w in r["what"].lower() for w in NOISY_WORDS)]
    if noisy:
        out.append(f"{len(noisy)} test/build commands returned 20k+ characters. Run them as `lean run -- CMD` (full log on disk).")
    if sm["rereads"]:
        out.append(f"{sum(n for _, n in sm['rereads'])} repeat reads of the same file within a session. Read a section, keep notes.")
    t = sm["tools"]
    mcp = sum(v["tokens"] for k, v in t.items() if k.startswith("mcp__"))
    if mcp > 50_000:
        out.append(f"MCP tool results added {fmt_tokens(mcp)} tokens. Ask connectors for fewer fields or smaller pages.")
    if sm["opus_helpers"]:
        out.append(f"{len(sm['opus_helpers'])} helper runs used Opus or Fable ({fmt_tokens(sm['opus_helper_effective'])} effective tokens); "
                   "give search, digests and checks to Haiku, routine code and docs to Sonnet.")
    if sm["lead_over_200k"]:
        out.append(f"{sm['lead_over_200k']} lead sessions went past 200k context; start a fresh session per wave "
                   "and hand off through the progress file.")
    return out


def report(sm: dict, top: int = 8) -> str:
    L = []
    span = f"{(sm['first'] or '?')[:10]} to {(sm['last'] or '?')[:10]}"
    L.append(f"Claude Code token audit: {sm['sessions']} sessions (+{sm['subagent_runs']} subagent runs), {span}")
    L.append("Measured: API usage per request. Estimated: tool results at 4 chars/token; 'carried' = re-read by later turns.")
    L.append("")
    L.append(f"{'project':24} {'sess':>4} {'reqs':>5} {'start avg':>9} {'cache rd':>8} {'cache wr':>8} {'output':>7}")
    for name, p in sorted(sm["projects"].items(), key=lambda kv: -kv[1]["cr"])[:12]:
        avg = sum(p["start"]) // len(p["start"]) if p["start"] else 0
        L.append(f"{name[:24]:24} {p['sessions']:>4} {p['requests']:>5} {fmt_tokens(avg):>9} {fmt_tokens(p['cr']):>8} "
                 f"{fmt_tokens(p['cw']):>8} {fmt_tokens(p['out']):>7}")
    L.append(f"Starting context: average {fmt_tokens(sm['start_avg'])}, largest {fmt_tokens(sm['start_max'])} tokens.")
    e = sm["effective"]
    L.append(f"Lead vs helpers (effective tokens): lead {fmt_tokens(e['lead'])} ({e['lead_share']:.0%}), "
             f"helpers {fmt_tokens(e['helpers'])} ({e['helpers_share']:.0%}).")
    L.append("By model: " + (", ".join(f"{k} {fmt_tokens(v['effective'])} ({v['share']:.0%})" for k, v in sm["families"].items()) or "none") + ".")
    L.append(f"Largest context: {fmt_tokens(sm['max_context'])} tokens; {sm['lead_over_200k']} lead sessions went past 200k.")
    L.append("")
    L.append(f"{'tool':28} {'calls':>5} {'result tok':>10} {'carried':>8}")
    for name, b in sorted(sm["tools"].items(), key=lambda kv: -kv[1]["carried"])[:top]:
        L.append(f"{name[:28]:28} {b['calls']:>5} {fmt_tokens(b['tokens']):>10} {fmt_tokens(b['carried']):>8}")
    L.append("")
    L.append("Heaviest single results (by carried cost):")
    for r in sm["top_results"]:
        L.append(f"  {fmt_tokens(r['tokens']):>6} x{fmt_tokens(r['carried']):>6}  {r['tool']}: {r['what'][:70]}  [{r['project'][:18]}]")
    if sm.get("instructions"):
        L.append("Instruction files loaded (size x times):")
        for f, v in list(sm["instructions"].items())[:6]:
            flag = "  over budget" if v["tokens"] > INSTRUCTION_BUDGET_TOKENS else ""
            L.append(f"  {fmt_tokens(v['tokens']):>6} x{v['loads']:<3} {f[-70:]}{flag}")
    if sm["rereads"]:
        L.append("Files read again in the same session:")
        for f, n in sm["rereads"]:
            L.append(f"  +{n}  {f[-80:]}")
    sug = suggestions(sm)
    if sug:
        L.append("")
        L.append("What to change:")
        L.extend(f"  - {x}" for x in sug)
    return "\n".join(L)


def history(args) -> int:
    """Per-session measurements the Stop hook saved on the shared branch: no transcripts needed, any machine."""
    from . import store
    from .common import find_repo
    repo = find_repo(None)
    store.fetch(repo)
    recs = sorted(store.read_all(repo, "sessions"), key=lambda r: r.get("at", ""))
    if not recs:
        print(f"lean audit --history: no session measurements on origin/{store.REF} for {repo.name} yet")
        return 1
    print(f"Sessions measured in {repo.name} (saved by the Stop hook; newest last):")
    print(f"  {'when':16} {'reqs':>5} {'max ctx':>8} {'compact':>7} {'effective':>9} {'tool out':>8} {'lean saved':>10}")
    for r in recs[-args.top * 3:]:
        kinds = r.get("kinds") or {}
        out = sum(v.get("tokens", 0) for v in kinds.values())
        lean = r.get("lean") or {}
        saved = tokens(sum(v["before"] - v["after"] for v in lean.values()))
        print(f"  {r.get('at', '')[:16].replace('T', ' '):16} {r.get('requests', 0):>5} {fmt_tokens(r.get('max_context', 0)):>8} "
              f"{r.get('compactions', 0):>7} {fmt_tokens(r.get('effective', 0)):>9} {fmt_tokens(out):>8} {fmt_tokens(saved):>10}")
    return 0


def run(args) -> int:
    if getattr(args, "history", False):
        return history(args)
    if getattr(args, "transcript", None):
        files = [Path(f) for f in args.transcript]
        base = files[0].parent
    else:
        base = Path(args.transcripts) if args.transcripts else HOME / ".claude" / "projects"
        files = transcript_files(base, args.days)
    if not files:
        print(f"lean audit: no transcripts under {base}")
        return 1
    sim_on = not getattr(args, "no_simulate", False)
    sessions = [parse_session(f, keep_text=sim_on) for f in files]
    if args.project:
        sessions = [s for s in sessions if args.project.lower() in s["project"].lower()]
    sm = summarize(sessions, args.top)
    sim = simulate(sessions) if sim_on else None
    if args.json:
        sm["kinds"] = by_kind(sessions)
        sm["simulated"] = sim
        print(json.dumps(sm, indent=1, default=str))
    else:
        print(report(sm, args.top))
        print()
        print("\n".join(kinds_report(sessions, sim)))
        if sim:
            print("  'with lean' replays today's hooks on the recorded output: Bash results that the hooks filter are")
            print("  re-cut with the same code; other kinds are unchanged. Reads of long files are counted, not replayed.")
        print()
        print("\n".join(length_report(sessions)))
    return 0
