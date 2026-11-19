"""Checks on the text a caller gives (names, notes, times). The menu and prices are the hub's."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass

CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
TIME_RE = re.compile(r"^(ASAP|([01]\d|2[0-3]):[0-5]\d)$")


@dataclass
class Finding:
    code: str
    message: str
    blocking: bool = True
    line_id: str = ""
    transfer: bool = False  # the agent should offer a human

    def as_dict(self) -> dict:
        return {k: v for k, v in asdict(self).items() if v not in ("", False) or k == "blocking"}


def check_text(value: str, field: str, max_bytes: int, line_id: str = "") -> list[Finding]:
    out = []
    if CONTROL_CHARS.search(value):
        out.append(Finding("bad_characters", f"{field} contains control characters", line_id=line_id))
    if len(value.encode()) > max_bytes:
        out.append(Finding("too_long", f"{field} is over {max_bytes} bytes", line_id=line_id))
    return out
