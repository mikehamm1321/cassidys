"""Codex sessions, measured the same way as Claude Code's: `lean audit --codex`.

Codex writes one JSONL file per session under ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl. Each line is
{"timestamp", "type", "payload"}; the numbers come from `event_msg` lines whose payload type is `token_count`
(`info.last_token_usage` per request: input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens),
which also carry `rate_limits` (primary and secondary windows: used_percent, window_minutes, resets_at): the
subscription use, read at the session's first and last request.
The model comes from `turn_context`, typed requests from `response_item` user messages. Prices are not applied
(OpenAI's differ by plan and model); the split into fresh input, cached input, output and reasoning is what
compares. Every field name used here was found in the Codex 0.173.0 binary (Dec 3, 2026); the numbers are not yet
checked against a real session. Unknown lines are skipped.
"""
import json
from pathlib import Path

from .common import HOME, fmt_tokens


def files(days: int | None = None) -> list:
    import time
    base = HOME / ".codex" / "sessions"
    if not base.is_dir():
        return []
    cutoff = time.time() - days * 86400 if days else 0
    return sorted(p for p in base.rglob("rollout-*.jsonl") if p.stat().st_mtime >= cutoff)


def limits(rl) -> dict:
    """Subscription use as Codex reports it: percent used of each window (e.g. 5 hours, a week), with its reset."""
    if not isinstance(rl, dict):
        return {}
    out = {}
    for name in ("primary", "secondary"):
        w = rl.get(name)
        if isinstance(w, dict) and w.get("used_percent") is not None:
            out[name] = {"used_percent": float(w["used_percent"]), "window_minutes": w.get("window_minutes"),
                         "resets_at": w.get("resets_at")}
    if out and rl.get("plan_type"):
        out["plan_type"] = rl["plan_type"]
    return out


def used(s: dict, name: str) -> float | None:
    """Percentage points of a window this session used (None when unknown or the window reset during it)."""
    a, b = s["limits_start"].get(name), s["limits_end"].get(name)
    if not a or not b or a.get("resets_at") != b.get("resets_at"):
        return None
    return round(b["used_percent"] - a["used_percent"], 2)


def parse(path: Path) -> dict:
    s = {"file": str(path), "model": "", "requests": 0, "asks": 0, "start_context": 0, "max_context": 0, "first": "",
         "fresh": 0, "cached": 0, "output": 0, "reasoning": 0, "tool_calls": 0, "cwd": "", "limits_start": {}, "limits_end": {}}
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return s
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        p = d.get("payload") if isinstance(d.get("payload"), dict) else {}
        s["first"] = s["first"] or d.get("timestamp", "")
        t = d.get("type")
        if t == "session_meta":
            s["cwd"] = p.get("cwd", "") or s["cwd"]
        elif t == "turn_context":
            s["model"] = p.get("model") or s["model"]
            s["cwd"] = p.get("cwd", "") or s["cwd"]
        elif t == "response_item":
            if p.get("type") == "message" and p.get("role") == "user":
                text = " ".join(c.get("text", "") for c in p.get("content") or [] if isinstance(c, dict))
                if text.strip() and not text.lstrip().startswith("<"):
                    s["asks"] += 1
            elif p.get("type") in ("function_call", "local_shell_call", "custom_tool_call"):
                s["tool_calls"] += 1
        elif t == "event_msg" and p.get("type") == "token_count":
            lim = limits(p.get("rate_limits"))
            if lim:
                s["limits_start"] = s["limits_start"] or lim
                s["limits_end"] = lim
            last = ((p.get("info") or {}).get("last_token_usage")) or {}
            if not last:
                continue
            inp = int(last.get("input_tokens") or 0)
            cached = int(last.get("cached_input_tokens") or 0)
            s["requests"] += 1
            s["start_context"] = s["start_context"] or inp
            s["max_context"] = max(s["max_context"], inp)
            s["fresh"] += max(0, inp - cached)
            s["cached"] += cached
            s["output"] += int(last.get("output_tokens") or 0)
            s["reasoning"] += int(last.get("reasoning_output_tokens") or 0)
    return s


def report(sessions: list) -> str:
    L = [f"Codex sessions: {len(sessions)}",
         f"  {'when':16} {'project':18} {'model':14} {'reqs':>5} {'asks':>4} {'start':>7} {'max ctx':>8} {'fresh in':>8} {'cached in':>9} {'output':>7} {'reasoning':>9} {'limit used':>10}"]
    for s in sessions[-20:]:
        L.append(f"  {s['first'][:16].replace('T', ' '):16} {Path(s['cwd']).name[:18]:18} {s['model'][:14]:14} {s['requests']:>5} "
                 f"{s['asks']:>4} {fmt_tokens(s['start_context']):>7} {fmt_tokens(s['max_context']):>8} {fmt_tokens(s['fresh']):>8} "
                 f"{fmt_tokens(s['cached']):>9} {fmt_tokens(s['output']):>7} {fmt_tokens(s['reasoning']):>9} {_lim(s):>10}")
    tot = {k: sum(s[k] for s in sessions) for k in ("fresh", "cached", "output", "reasoning")}
    allin = tot["fresh"] + tot["cached"]
    if allin:
        L.append(f"  input was {tot['cached'] / allin:.0%} cached; reasoning was {tot['reasoning'] / max(1, tot['output']):.0%} of output.")
    return "\n".join(L)


def _lim(s: dict) -> str:
    parts = []
    for name in ("primary", "secondary"):
        u = used(s, name)
        w = (s["limits_end"].get(name) or {}).get("window_minutes")
        if u is not None:
            parts.append(f"{u:+g}%/{(str(w // 60) + 'h') if isinstance(w, int) and w < 1440 else (str(w // 1440) + 'd') if isinstance(w, int) else '?'}")
    return " ".join(parts) or "-"


def run(args) -> int:
    fs = [Path(f) for f in args.transcript] if getattr(args, "transcript", None) else files(args.days)
    if not fs:
        print("lean audit --codex: no Codex sessions under ~/.codex/sessions")
        return 1
    sessions = [s for s in (parse(f) for f in fs) if s["requests"]]
    if args.json:
        print(json.dumps(sessions, indent=1))
    else:
        print(report(sessions))
    return 0
