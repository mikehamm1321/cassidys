"""lean section: read one part of a long Markdown file instead of the whole file.

    lean section docs/PROGRESS.md                       headings with line numbers and token sizes
    lean section docs/PROGRESS.md "Current state"       that section only
    lean section docs/PROGRESS.md "Session log" --newest   the first entry under that heading
"""
import re
from pathlib import Path

from .common import fmt_tokens, tokens

HEAD = re.compile(r"^(#{1,6})\s+(.*\S)\s*$")


def headings(lines: list) -> list:
    """(index, level, title) for each heading outside fenced code."""
    out, fence = [], False
    for i, ln in enumerate(lines):
        if ln.lstrip().startswith(("```", "~~~")):
            fence = not fence
            continue
        m = None if fence else HEAD.match(ln)
        if m:
            out.append((i, len(m.group(1)), m.group(2)))
    return out


def span(lines: list, hs: list, k: int) -> tuple:
    i, level, _ = hs[k]
    end = len(lines)
    for j, lv, _ in hs[k + 1:]:
        if lv <= level:
            end = j
            break
    return i, end


def find(hs: list, query: str) -> int | None:
    q = query.lower().lstrip("# ").strip()
    exact = [k for k, (_, _, t) in enumerate(hs) if t.lower() == q]
    if exact:
        return exact[0]
    part = [k for k, (_, _, t) in enumerate(hs) if q in t.lower()]
    return part[0] if part else None


def run(args) -> int:
    path = Path(args.file)
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError as e:
        print(f"lean section: {e}")
        return 2
    hs = headings(lines)
    if not args.heading:
        total = tokens(sum(len(x) + 1 for x in lines))
        print(f"{path}  {len(lines)} lines  ~{fmt_tokens(total)} tokens")
        for k, (i, lv, t) in enumerate(hs):
            if lv > args.depth:
                continue
            a, b = span(lines, hs, k)
            size = tokens(sum(len(x) + 1 for x in lines[a:b]))
            print(f"  L{i + 1:<5} {'  ' * (lv - 1)}{'#' * lv} {t[:90]}  (~{fmt_tokens(size)})")
        return 0
    k = find(hs, args.heading)
    if k is None:
        print(f"lean section: no heading matching {args.heading!r} in {path}")
        return 1
    if args.newest:
        level = hs[k][1]
        a0, b0 = span(lines, hs, k)
        kids = [j for j in range(k + 1, len(hs)) if hs[j][0] < b0 and hs[j][1] == level + 1]
        if kids:
            k = kids[0]
    a, b = span(lines, hs, k)
    body = lines[a:b]
    if args.max_lines and len(body) > args.max_lines:
        body = body[: args.max_lines] + [f"[... {len(lines[a:b]) - args.max_lines} more lines; L{a + 1}-L{b} in {path}]"]
    print(f"[{path} L{a + 1}-L{b}]")
    print("\n".join(body))
    return 0
