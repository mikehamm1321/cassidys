"""Checks on the text a caller gives (names, notes, times). The menu and prices are the hub's."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass

CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
TIME_RE = re.compile(r"^(ASAP|([01]\d|2[0-3]):[0-5]\d)$")

# A phone, card or account number: a run of 7 or more digits once spaces, dashes, dots, slashes and
# parentheses between the digits are left out ("831 555-0199", "(831) 555.0199", "4111 1111 1111 1111").
# Pizza notes keep their short numbers: "cut in 12", "2 liter", "ready at 5:30", "10 wings".
# \d is any Unicode decimal digit (full-width too); dashes include the Unicode hyphens and dashes.
_BETWEEN_DIGITS = r"\s\-\u2010-\u2015\u2212./(),_*+\u00b7"
LONG_NUMBER = re.compile(rf"\d(?:[{_BETWEEN_DIGITS}]*\d){{6,}}")
NOTE_HAS_NUMBER = ("a note cannot hold a phone or card number; leave the number out "
                   "(the phone is taken with set_customer)")
NAME_HAS_DIGIT = ("a first name cannot contain digits; ask for the caller's first name "
                  "(the phone is taken with set_customer)")
# Line breaks and tabs: a note with one prints as several ticket lines.
_LINE_BREAKS = re.compile(r" *[\r\n\t\x85\u2028\u2029]+ *")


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


def one_line(value: str) -> str:
    """A note as it may be sent and printed: each line break or tab (with the spaces around it) becomes
    one space, then the ends are trimmed. Other control characters are left for check_text to refuse."""
    return _LINE_BREAKS.sub(" ", value or "").strip()


def has_long_number(value: str) -> bool:
    """True if the text holds a phone, card or account number (LONG_NUMBER)."""
    return LONG_NUMBER.search(value or "") is not None


def redact_numbers(value: str) -> str:
    """The text with each phone, card or account number (LONG_NUMBER) replaced by "[number]"."""
    return LONG_NUMBER.sub("[number]", value or "")


def has_digit(value: str) -> bool:
    return re.search(r"\d", value or "") is not None
