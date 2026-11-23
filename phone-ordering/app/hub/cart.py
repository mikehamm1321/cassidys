"""The phone agent's draft <-> the Cassidy's POS hub (docs/POS_INTEGRATION.md §3, §4.3-4.5).

Pure functions, no I/O. Nothing here computes a price: every amount is the hub quote's
integer cents, turned into "$12.34" only to be spoken.
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.hub.models import HUB_PORTION, HUB_STYLE, HubLine, HubOption
from app.orders.models import SPLITS, split_styles

NOTE_LIMIT = 500  # the hub's limit for the whole stored note
NOTE_PREFIX = "AI phone order for {name} · "  # what the hub puts before the agent's note
NAME_LIMIT = 60
_PHONE = re.compile(r"\+?[0-9 ()-]{7,20}")
_TIME = re.compile(r"([01]?\d|2[0-3]):([0-5]\d)")


class CartError(ValueError):
    """The draft cannot be sent as it is. `message` is written for the agent to act on."""

    def __init__(self, code: str, message: str, line_id: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.line_id = line_id


# ---- 1. cart -------------------------------------------------------------------------------

def _modifier(option: HubOption, *, in_section: bool) -> dict:
    mod: dict = {"modifierId": option.option_id}
    if option.action != "ADD":
        mod["action"] = option.action
    if not in_section and option.portion != "WHOLE":
        mod["portion"] = HUB_PORTION[option.portion]
    if option.action == "SUBSTITUTE" and option.replaces_option_id:
        mod["replacesModifierId"] = option.replaces_option_id
    return mod


def _line(line: HubLine, *, for_revise: bool) -> dict:
    styles = split_styles(set(line.section_items) | {o.portion for o in line.options})
    if len(styles) > 1:
        raise CartError(
            "mixed_split_styles",
            "One pizza can be split only one way (halves, thirds or quarters). "
            "Put every section and topping of this line on the same kind of split.",
            line.line_id)
    out: dict = {"itemId": line.item_id, "variantId": line.size_id, "quantity": line.quantity}
    if for_revise and line.hub_line_id:
        out["lineId"] = line.hub_line_id
    if line.section_items:
        style = next(iter(styles))
        whole = [o for o in line.options if o.portion == "WHOLE"]
        out["sections"] = {"style": HUB_STYLE[style], "parts": [{
            "portion": HUB_PORTION[portion],
            "itemId": line.section_items.get(portion, line.item_id),
            "modifiers": [_modifier(o, in_section=True) for o in line.options if o.portion == portion],
        } for portion in SPLITS[style]]}
    else:
        whole = line.options
    if whole:
        out["modifiers"] = [_modifier(o, in_section=False) for o in whole]
    if line.instructions.strip():
        out["note"] = line.instructions.strip()
    return out


def to_hub_cart(lines: list[HubLine], *, no_ranch: bool = False, for_revise: bool = False) -> dict:
    """The hub's cart. Only ids, quantities, options and notes: never a price or a tender."""
    cart: dict = {"lines": [_line(line, for_revise=for_revise) for line in lines]}
    if no_ranch:
        cart["declinedComplimentary"] = ["ranch"]
    return cart


# ---- 2. fulfillment ------------------------------------------------------------------------

def to_hub_fulfillment(order_type: str | None, requested_time: str, order_instructions: str, *,
                       now_iso: str, time_zone: str) -> dict:
    """`now_iso` and `time_zone` are the hub's own clock and zone (its status answer)."""
    out: dict = {"type": order_type}
    when = (requested_time or "").strip()
    if when and when.upper() != "ASAP":
        m = _TIME.fullmatch(when)
        if not m:
            raise CartError("bad_time", 'The time must be "ASAP" or 24-hour "HH:MM" in the shop\'s local time.')
        try:
            zone = ZoneInfo(time_zone)
            now = datetime.fromisoformat(now_iso)
        except (ZoneInfoNotFoundError, ValueError) as e:
            raise CartError("bad_clock", f"The shop's clock or time zone could not be read ({e}).") from e
        if now.tzinfo is None:
            raise CartError("bad_clock", "The shop's clock has no UTC offset.")
        now = now.astimezone(zone)
        day = now.date()
        at = datetime(day.year, day.month, day.day, int(m[1]), int(m[2]), tzinfo=zone)
        if at <= now:
            # Never move it to tomorrow without the caller knowing: the read-back says no day.
            raise CartError("time_passed", "That time has already passed today. Ask the caller for a later "
                                           "time today, or as soon as possible.")
        out["scheduledAt"] = at.isoformat(timespec="seconds")
    note = (order_instructions or "").strip()
    if note:
        out["note"] = note
    return out


# ---- 3. caller -----------------------------------------------------------------------------

def _first_name(first_name: str) -> str:
    words = (first_name or "").split()
    return words[0] if words and len(words[0]) <= NAME_LIMIT else ""


def to_hub_caller(first_name: str, phone: str) -> dict:
    """Name and phone in the forms the hub accepts; a field it would refuse is left out."""
    out: dict = {}
    name = _first_name(first_name)
    if name:
        out["name"] = name
    raw = (phone or "").strip()
    digits = re.sub(r"\D", "", raw)
    if len(digits) == 10:
        out["phone"] = "+1" + digits
    elif len(digits) == 11 and digits.startswith("1"):
        out["phone"] = "+" + digits
    elif _PHONE.fullmatch(raw) and len(digits) >= 7:
        out["phone"] = raw
    return out


# ---- 4. note -------------------------------------------------------------------------------

def _hub_len(text: str) -> int:
    """Length as the hub (JavaScript) counts it: UTF-16 units, so never fewer than ours."""
    return len(text.encode("utf-16-le")) // 2


def note_room(first_name: str) -> int:
    """How many characters the order note may have before the hub refuses the request."""
    return NOTE_LIMIT - _hub_len(NOTE_PREFIX.format(name=_first_name(first_name)))


def check_note(first_name: str, note: str) -> None:
    room = note_room(first_name)
    size = _hub_len((note or "").strip())
    if size > room:
        raise CartError(
            "note_too_long",
            f"The order note is {size} characters and the shop takes at most {room}. Do not cut it: "
            "ask the caller for a shorter note, or transfer the call to the team.")


# ---- 5. read-back --------------------------------------------------------------------------

_FRACTIONS = {"½": "half", "⅓": "one third", "¼": "one quarter"}
_PORTION_WORDS = {
    "WHOLE": "", "LEFT": "on the left half", "RIGHT": "on the right half",
    "T1": "on the first third", "T2": "on the second third", "T3": "on the last third",
    "Q1": "on quarter 1", "Q2": "on quarter 2", "Q3": "on quarter 3", "Q4": "on quarter 4",
}
# What the hub's kitchen label starts with for each action (POS ACTION_PRINT_PREFIX).
_KITCHEN_PREFIX = {"REMOVE": ("NO ",), "LIGHT": ("LIGHT ",), "EXTRA": ("XTRA ", "EXTRA "),
                   "DOUBLE": ("DBL ", "DOUBLE "), "SUBSTITUTE": ("SUB ", "SUBSTITUTE "), "ON_SIDE": ("SIDE ",)}
_ACTION_WORDS = {"REMOVE": "no {x}", "LIGHT": "light {x}", "EXTRA": "extra {x}", "DOUBLE": "double {x}",
                 "ON_SIDE": "{x} on the side", "SUBSTITUTE": "substitute {x}", "ADD": "{x}"}


def _spoken(text: str) -> str:
    for mark, word in _FRACTIONS.items():
        text = text.replace(mark, word + " ")
    text = text.replace(" / ", " and ")
    return re.sub(r"\s+", " ", text).strip()


def _say_modifier(mod: dict) -> str:
    action = mod.get("action") or "ADD"
    label = str(mod.get("label") or "").strip()
    for prefix in _KITCHEN_PREFIX.get(action, ()):
        if label.upper().startswith(prefix):
            label = label[len(prefix):].strip()
            break
    if label.isupper():  # ticket capitals ("NO BLACK OLIVES", "PAN") are not for reading aloud
        label = label.lower()
    said = _ACTION_WORDS.get(action, "{x}").format(x=_spoken(label))
    where = _PORTION_WORDS.get(mod.get("portion") or "WHOLE", "")
    return f"{said} {where}".strip()


def _say_line(line: dict) -> str:
    kitchen = line.get("kitchen") or {}
    name = kitchen.get("name")
    if not name:
        variant = line.get("variantName") or ""
        name = f"{'' if variant == 'Regular' else variant} {line.get('itemName') or ''}"
    text = f"{line.get('quantity', 1)} {_spoken(name)}"
    mods = kitchen.get("modifiers") or []
    have = [_say_modifier(m) for m in mods if (m.get("action") or "ADD") != "REMOVE"]
    without = [_say_modifier(m) for m in mods if m.get("action") == "REMOVE"]
    if have:
        text += " with " + ", ".join(have)
    if without:
        text += ", " + ", ".join(without)
    note = (kitchen.get("note") or "").strip()
    if note:
        text += f" (note: {note})"
    return text


def format_cents(cents: int) -> str:
    """Integer cents as speech: 10620 -> "$106.20". Formatting only, never arithmetic on a price."""
    if isinstance(cents, bool) or not isinstance(cents, int) or cents < 0:
        raise CartError("bad_quote", "The shop's total is missing; get a new quote before reading the order back.")
    whole, part = divmod(cents, 100)
    return f"${whole:,}.{part:02d}"


def _say_time(requested_time: str) -> str:
    when = (requested_time or "").strip()
    m = _TIME.fullmatch(when)
    if not m:
        return "as soon as possible"
    hour, minute = int(m[1]), m[2]
    return f"at {hour % 12 or 12}:{minute} {'AM' if hour < 12 else 'PM'}"


# The hub's notice that the menu is not verified yet: the read-back already calls the total an estimate.
_PLACEHOLDER_NOTICE = "Menu prices are placeholders"
_SPOKEN_FRACTIONS = {"½": "half", "⅓": "third", "¼": "quarter"}


def order_warnings(quote: dict) -> list[str]:
    """What the hub says about this order that the caller must hear before saying yes.

    Since POS Q-80 (2026-11-22) a sold-out topping that comes with a pizza is left off by the hub,
    and only the quote's warnings say so ("No Mushrooms today: it is sold out, so it is left off
    the Large Combination Pizza"). Without this the caller would agree to a pizza they won't get.
    """
    out: list[str] = []
    for warning in quote.get("warnings") or []:
        text = str(warning).strip()
        # Only what the hub left off is the caller's business; any other hub notice (the placeholder
        # menu, a combo's pricing) is not read out or bound into the caller's yes.
        if not text or text.startswith(_PLACEHOLDER_NOTICE) or "left off" not in text:
            continue
        for symbol, word in _SPOKEN_FRACTIONS.items():  # "Large ½ Combination / ½ Pepperoni"
            text = text.replace(symbol, word)
        out.append(text.replace(" / ", " and "))
    return out


def replay_from_quote(quote: dict, *, order_type: str | None, requested_time: str, first_name: str,
                      phone_last4: str, no_ranch: bool, estimate: bool = False) -> str:
    """The read-back the caller hears, from a successful hub quote and nothing else."""
    if not quote.get("ok", True):
        raise CartError("bad_quote", "The shop could not price this order yet; settle its questions first.")
    items = [_say_line(line) for line in quote.get("lines") or []]
    free = [f"{c['quantity']} free {c.get('label', '')}".strip() for c in quote.get("complimentary") or []
            if not c.get("declined") and int(c.get("quantity") or 0) > 0
            and not (no_ranch and c.get("ruleId") == "ranch")]
    order = "; ".join(items)
    if free:
        order += "; comes with " + " and ".join(free)
    notes = order_warnings(quote)
    if notes:  # a topping the hub left off: said with the order, before the caller's yes
        order += ". Please note: " + ". ".join(note.rstrip(".") for note in notes)
    where = {"PICKUP": "carryout", "DINE_IN": "dine in", "DELIVERY": "delivery"}.get(order_type or "", "")
    details = [f"{where} {_say_time(requested_time)}".strip()]
    if first_name.strip():
        details.append(f"for {first_name.strip()}")
    if phone_last4:
        details.append(f"callback number ending {phone_last4}")
    detail_text = ", ".join(details)
    total = format_cents(quote.get("totalCents"))
    lead = "The estimated total is" if estimate else "The total is"
    return f"{order}. {detail_text[:1].upper()}{detail_text[1:]}. {lead} {total} including tax."


# ---- 6. consent token ----------------------------------------------------------------------

def replay_token(cart: dict, caller: dict, fulfillment: dict, quote: dict) -> str:
    """Binds the caller's yes to this exact order, total, menu version and what the hub left off."""
    canonical = json.dumps(
        {"cart": cart, "caller": caller, "fulfillment": fulfillment,
         "totalCents": quote.get("totalCents"), "menuVersionId": quote.get("menuVersionId"),
         "warnings": order_warnings(quote)},
        sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode()).hexdigest()[:16]


# ---- 7. clarifications ---------------------------------------------------------------------

_LINE_PATH = re.compile(r"lines\.(\d+)(?:\.|$)")


def _how(fix: str, keep: object) -> str:
    if fix == "replace":
        return "use the caller's pick in place of the item/size/option named"
    if fix == "add":
        return "add the caller's pick to this line"
    if fix == "keep":
        return f"keep at most {keep} of these"
    return "ask the caller, then change the order"


def clarifications_for_agent(clarifications: list[dict], lines: list[HubLine]) -> list[dict]:
    """What the LLM is told for each hub clarification. `choice_ids`, `fix` and `path` are for
    the tool layer to apply the caller's pick; ids are never spoken."""
    out = []
    for c in clarifications:
        path = c.get("path") or ""
        m = _LINE_PATH.match(path)
        index = int(m[1]) if m else -1
        options = c.get("options") or []
        fix = c.get("fix") or "none"
        out.append({
            "line_id": lines[index].line_id if 0 <= index < len(lines) else None,
            "problem": c.get("code", ""),
            "ask": c.get("ask") or c.get("message", ""),
            "choices": [o.get("name", "") for o in options],
            "choice_ids": [o.get("id", "") for o in options],
            "how": _how(fix, c.get("keep")),
            "fix": fix if fix in ("replace", "add", "keep") else "none",
            "path": path,
        })
    return out


# ---- 8. hub line ids -----------------------------------------------------------------------

def apply_hub_line_ids(lines: list[HubLine], quote_lines: list[dict]) -> None:
    """After create/revise: the hub answers the lines in the order sent; keep its ids to revise."""
    if len(lines) != len(quote_lines):
        raise CartError("line_count_mismatch",
                        f"The shop answered {len(quote_lines)} lines for the {len(lines)} sent.")
    for line, answered in zip(lines, quote_lines):
        line.hub_line_id = str(answered.get("lineId") or "")
