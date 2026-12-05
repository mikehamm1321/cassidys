"""What Claude sees from a long command: three honest views of a full log kept on disk.

    test  tests, builds, type checks: count lines (passed, failed, skipped, cancelled), failing files and a build's
          page list, pass or fail; on a failure also the distinct error lines with the lines that follow them (the
          assertion, the stack) and the tail. Each part is capped (the last 16 count lines and 60 failing files, the
          first 400 page lines, 40 error lines and 120 lines of detail); the log path is always printed.
    json  API answers (gh api, curl): the same data without URL and id fields, empty values and avatar
          noise; users and repos shortened to their names; long arrays cut with a count.
    cap   anything else (git, grep, cat): short output passes through unchanged; long lines are cut and a
          long output shows its head and tail with the log path, so Claude can grep or sed the rest.

Used only by commands run by hand: `lean run` and `lean json`. No hook calls this. The command's exit code is never changed here.
"""
import json
import re

from .runner import build_pages, digest as _digest, failing_files

PASS_THROUGH_CHARS = 2_000  # smaller than this: show as is in every mode
CAP_CHARS = 10_000          # cap mode shows output up to this size whole
JSON_CHARS = 16_000         # compacted JSON is dense, so it gets more room
LINE_CHARS = 500            # longer lines (minified code, JSON on one line) are cut
HEAD, TAIL = 100, 30
FAIL_BUDGET = 120           # most lines of failure detail


def cut_line(line: str, n: int = LINE_CHARS) -> str:
    return line if len(line) <= n else f"{line[:n]}…[+{len(line) - n} chars]"


# ---------------------------------------------------------------- test

def failure_blocks(lines: list, signal: list, budget: int = FAIL_BUDGET) -> list:
    """Each distinct failure line with what follows it, until a blank line or the next failure (15 lines max)."""
    starts = sorted({at - 1 for _, _, at in signal})
    out, used, last_end = [], 0, -1
    for k, s in enumerate(starts):
        if used >= budget:
            out.append(f"  … {len(starts) - k} more failure blocks in the log")
            break
        a = max(s, last_end)
        nxt = starts[k + 1] if k + 1 < len(starts) else len(lines)
        b = a
        while b < min(nxt, a + 15, len(lines)) and (b == a or lines[b].strip()):
            b += 1
        if b <= a:
            continue
        if a > last_end + 1 and out:
            out.append("  …")
        for i in range(a, b):
            out.append(f"  L{i + 1}: {cut_line(lines[i].rstrip(), 300)}")
            used += 1
        last_end = b
    return out


def test_view(text: str, code: int, header: str) -> str:
    lines = text.splitlines()
    signal, summary, kinds = _digest(lines, max_signal=40)
    failed, pages = failing_files(lines), build_pages(lines)
    if code != 0 and len(text) <= PASS_THROUGH_CHARS * 2:  # a short failure: the whole output is the clearest view
        return header + "\n" + text.rstrip()
    L = [header]
    L += [f"  {s}" for s in summary]
    if failed:
        L.append(f"  failing ({len(failed)}):")
        L += [f"    {f}" for f in failed]
    if pages:
        L.append("  pages:")
        L += [f"    {x}" for x in pages]
    if code == 0:
        return "\n".join(L)
    if signal:
        L.append(f"  {kinds} distinct problem lines; each with the lines after it:")
        L += failure_blocks(lines, signal)
    shown = set()
    for b in L:
        m = re.match(r"  L(\d+): ", b)
        if m:
            shown.add(int(m.group(1)) - 1)
    last = [i for i, x in enumerate(lines) if x.strip()][-10:]
    rest = [i for i in last if i not in shown]
    if rest:
        L.append("  last lines:")
        L += [f"    {cut_line(lines[i].rstrip(), 300)}" for i in rest]
    return "\n".join(L)


# ---------------------------------------------------------------- json

DROP_KEYS = re.compile(r"(^|_)(url|node_id|gravatar_id|avatar_url|etag)$")
KEEP_KEYS = {"html_url", "url"}  # url is kept only when there is no html_url beside it


def _small(v):
    """A GitHub user or repo object, reduced to the name a reader needs."""
    if isinstance(v, dict):
        if "login" in v and ("avatar_url" in v or "node_id" in v):
            return v["login"]
        if "full_name" in v and "owner" in v:
            return v["full_name"]
    return None


def compact(v, depth=0, max_items=30, max_str=4000):
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if DROP_KEYS.search(k) and not (k == "html_url" or (k == "url" and "html_url" not in v)):
                continue
            if x is None or x == "" or x == [] or x == {}:
                continue
            if k == "verification" and isinstance(x, dict):  # commit signatures: keep the verdict, drop the blob
                out[k] = x.get("verified")
                continue
            s = _small(x)
            out[k] = s if s is not None else compact(x, depth + 1, max_items, max_str)
        return out
    if isinstance(v, list):
        items = [compact(x, depth + 1, max_items, max_str) for x in v[:max_items]]
        if len(v) > max_items:
            items.append(f"… {len(v) - max_items} more items")
        return items
    if isinstance(v, str) and len(v) > max_str:
        return v[:max_str] + f"…[+{len(v) - max_str} chars]"
    return v


def parse_json(text: str):
    t = text.strip()
    if not t or t[0] not in "[{":
        return None
    try:
        return json.loads(t)
    except ValueError:
        pass
    # gh api --paginate prints one array per page back to back: ][ joins them
    try:
        return json.loads("[" + re.sub(r"\]\s*\[", ",", t)[1:]) if t.startswith("[") else None
    except ValueError:
        return None


def json_view(text: str, header: str):
    data = parse_json(text)
    if data is None:
        return None
    c = compact(data)
    dump = lambda v: json.dumps(v, ensure_ascii=False, separators=(",", ":"))
    if isinstance(c, list):  # one item per line, so a long answer is cut between items, not inside one
        small = "[\n" + ",\n".join(dump(x) for x in c) + "\n]"
    elif isinstance(c, dict):
        small = "{\n" + ",\n".join(f"{dump(k)}:{dump(v)}" for k, v in c.items()) + "\n}"
    else:
        small = dump(c)
    if len(small) >= len(text):
        return None
    note = f"{header}  json {len(text):,}->{len(small):,} chars (URL/id fields, empty values dropped; users/repos as names)"
    return note + "\n" + cap_view(small, "", log_hint=False, line_chars=3000, limit=JSON_CHARS)


# ---------------------------------------------------------------- cap

def cap_view(text: str, header: str, log_hint: bool = True, line_chars: int = LINE_CHARS, limit: int = CAP_CHARS) -> str:
    CAP = limit
    lines = [cut_line(x, line_chars) for x in text.splitlines()]
    cut = "\n".join(lines)
    if len(cut) <= CAP:
        return (header + "\n" if header else "") + cut
    head, tail, used = [], [], 0
    for ln in lines[:HEAD]:
        if used + len(ln) > CAP * 0.7:
            break
        head.append(ln)
        used += len(ln) + 1
    for ln in reversed(lines[len(head):][-TAIL:]):
        if used + len(ln) > CAP:
            break
        tail.insert(0, ln)
        used += len(ln) + 1
    skipped = len(lines) - len(head) - len(tail)
    mid = f"… {skipped:,} lines not shown ({len(text):,} chars in all)"
    if log_hint and header:
        mid += "; grep -n or sed -n 'A,Bp' on the log for the rest"
    return "\n".join(([header] if header else []) + head + [mid] + tail)


def view(mode: str, text: str, code: int, header: str) -> str:
    """The text Claude sees. Small output is always shown whole."""
    if len(text) <= PASS_THROUGH_CHARS:
        return text.rstrip() if mode != "test" else (header + "\n" + text.rstrip()).rstrip()
    if mode == "test":
        return test_view(text, code, header)
    if mode == "json":
        v = json_view(text, header)
        if v is not None:
            return v
    return cap_view(text, header)
