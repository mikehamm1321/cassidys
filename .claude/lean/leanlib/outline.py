"""lean outline: the shape of a code file, then just the part you need, instead of reading it whole.

    lean outline src/lib/support/ops.ts                 top-level declarations with line ranges and token sizes
    lean outline src/lib/support/ops.ts updateLine      that declaration only, with line numbers
    lean outline app.py --all                           also nested methods (Python classes, TS class members)

Works on TypeScript/JavaScript (.ts .tsx .js .jsx .mjs .cjs), Python and Markdown (headings, like lean section).
It reads structure from the text (no parser): a declaration starts at a line that begins with a keyword
(export, function, const, class, interface, type, def, async def, ...) at the file's top level, and runs to the
line before the next one. Good enough to find the part you need; Read the printed line range for the rest.
"""
import re
from pathlib import Path

from .common import fmt_tokens, tokens

TS_DECL = re.compile(
    r"^(export\s+(default\s+)?)?(declare\s+)?(async\s+)?"
    r"(function\*?|const|let|var|class|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)"
)
TS_DEFAULT = re.compile(r"^export\s+default\s+(?!function|class|async)")
TS_MEMBER = re.compile(r"^\s{2}(?:(?:public|private|protected|static|async|readonly|get|set)\s+)*([A-Za-z_$][\w$]*)\s*[(=:<]")
TS_OBJ_KEY = re.compile(r"^\s{2}([A-Za-z_$][\w$]*)\s*:\s*(async\s*)?(\(|function|\{)")
PY_DECL = re.compile(r"^(async\s+def|def|class)\s+([A-Za-z_]\w*)")
PY_MEMBER = re.compile(r"^\s{4}(async\s+def|def)\s+([A-Za-z_]\w*)")
PY_ASSIGN = re.compile(r"^([A-Z_][A-Z0-9_]*)\s*(:[^=]+)?=")
MD_HEAD = re.compile(r"^(#{1,6})\s+(.*\S)")

KINDS = {"function*": "function", "abstract class": "class"}


def lang(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"}:
        return "ts"
    if ext == ".py":
        return "py"
    if ext in {".md", ".markdown"}:
        return "md"
    return "?"


def declarations(lines: list, kind: str, nested: bool = False) -> list:
    """(line index, kind, name, depth) for each declaration; depth 1 = nested member."""
    out, fence = [], False
    for i, ln in enumerate(lines):
        if kind == "md":
            if ln.lstrip().startswith(("```", "~~~")):
                fence = not fence
                continue
            m = None if fence else MD_HEAD.match(ln)
            if m:
                out.append((i, "#" * len(m.group(1)), m.group(2), 0))
            continue
        if kind == "py":
            m = PY_DECL.match(ln)
            if m:
                out.append((i, "def" if "def" in m.group(1) else "class", m.group(2), 0))
            elif PY_ASSIGN.match(ln):
                out.append((i, "const", PY_ASSIGN.match(ln).group(1), 0))
            elif nested and (m := PY_MEMBER.match(ln)):
                out.append((i, "method", m.group(2), 1))
            continue
        m = TS_DECL.match(ln)
        if m:
            k = re.sub(r"\s+", " ", m.group(5))
            out.append((i, KINDS.get(k, k), m.group(6), 0))
        elif TS_DEFAULT.match(ln):
            out.append((i, "default", "default", 0))
        elif nested and (m := TS_MEMBER.match(ln) or TS_OBJ_KEY.match(ln)):
            if m.group(1) not in {"if", "for", "while", "switch", "return", "const", "let", "case"}:
                out.append((i, "member", m.group(1), 1))
    return out


def spans(lines: list, decls: list) -> list:
    """Each declaration with its end: the line before the next declaration at the same or a shallower depth.
    Leading comments and blank lines before the next declaration stay with it, not with this one."""
    out = []
    for k, (i, kind, name, depth) in enumerate(decls):
        end = len(lines)
        for j, _, _, d in decls[k + 1:]:
            if d <= depth:
                end = j
                break
        while end - 1 > i and (not lines[end - 1].strip() or lines[end - 1].lstrip().startswith(("//", "/*", "*", "#", '"""'))):
            end -= 1
        out.append((i, end, kind, name, depth))
    return out


def run(args) -> int:
    path = Path(args.file)
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError as e:
        print(f"lean outline: {e}")
        return 2
    kind = lang(path)
    if kind == "?":
        print(f"lean outline: no outline for {path.suffix or 'this file'}; use Read with an offset, or grep -n")
        return 2
    decls = spans(lines, declarations(lines, kind, nested=args.all or bool(args.name)))
    total = tokens(sum(len(x) + 1 for x in lines))
    if not args.name:
        print(f"{path}  {len(lines)} lines  ~{fmt_tokens(total)} tokens  {len([d for d in decls if d[4] == 0])} declarations")
        for i, end, k, name, depth in decls:
            size = tokens(sum(len(x) + 1 for x in lines[i:end]))
            print(f"{'    ' if depth else '  '}{i + 1:>5}-{end:<5} {k:<9} {name}  ~{fmt_tokens(size)}")
        if not decls:
            print("  (no declarations found)")
        return 0
    want = args.name.lower()
    hit = [d for d in decls if d[3].lower() == want] or [d for d in decls if want in d[3].lower()]
    if not hit:
        names = ", ".join(sorted({d[3] for d in decls if d[4] == 0})[:30])
        print(f"lean outline: no declaration named {args.name!r} in {path}. Declarations: {names}")
        return 1
    i, end, k, name, _ = hit[0]
    stop = end if not args.max_lines else min(end, i + args.max_lines)
    print(f"{path}:{i + 1}-{end}  {k} {name}" + (f"  ({len(hit) - 1} more match)" if len(hit) > 1 else ""))
    for n in range(i, stop):
        print(f"{n + 1:>5}  {lines[n]}")
    if stop < end:
        print(f"  ... {end - stop} more lines (to line {end})")
    return 0
