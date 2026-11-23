"""The call flow: orders go to the Cassidy's POS hub.

app/service.py keeps sessions, locks, the state machine, consent and the staff API. This
module answers the tools whose truth now lives on the hub: the menu, what is valid, every
price, and the order itself. Rules (docs/POS_INTEGRATION.md):
  * no price is computed here: every amount is the hub's quote, in integer cents;
  * the caller is told the order is with the team only after the hub answered the create;
  * if the hub cannot be reached nothing is placed and the caller is handed to a person.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import TYPE_CHECKING

from pydantic import ValidationError

from app.config import AIMode
from app.db import models as m
from app.hub import cart as hub_cart
from app.hub.client import HubClient, HubError, HubNotPriceable, HubRateLimited, HubUnavailable
from app.hub.menu import HubMenu
from app.hub.models import HubLine
from app.hub.prompts import HUB_TOOL_RULES
from app.hub.tools import hub_tool_specs
from app.orders.models import OrderDraft
from app.orders.models import OrderStatus as S
from app.orders.state import customer_message
from app.orders.checks import (NAME_HAS_DIGIT, NOTE_HAS_NUMBER, TIME_RE, check_text, has_digit, has_long_number,
                               one_line, redact_numbers)

if TYPE_CHECKING:
    from app.service import Runtime

logger = logging.getLogger("cassidys.hub")

STATUS_SECONDS = 30.0
UNSURE_SAY = ("I wasn't able to confirm that the shop received your order. "
              "Let me get you a team member to check it with you.")
SWITCHED_SAY = "I'm sorry, I can't place the order right now. Let me get you a team member."
OFFLINE_SAY = "I'm having trouble reaching the shop's system, so I can't place the order. Let me get you a team member."
# Spanish twins, spoken instead when the caller's last clear language is Spanish (the worker chooses).
UNSURE_SAY_ES = ("No pude confirmar que la pizzería haya recibido su orden. "
                 "Le comunico con alguien del equipo para que la revise con usted.")
SWITCHED_SAY_ES = "Lo siento, no puedo enviar su orden en este momento. Le comunico con alguien del equipo."
OFFLINE_SAY_ES = ("Tengo problemas para comunicarme con el sistema de la pizzería, así que no puedo enviar su "
                  "orden. Le comunico con alguien del equipo.")
PICKUP_ONLY = ("only carryout orders can be taken by the automated assistant; "
               "offer carryout or a team member")


def _tool_error(code: str, message: str, **extra):
    from app.service import ToolError
    return ToolError(code, message, **extra)


def money(cents: int) -> str:
    """Cents to speech. Formatting only: no arithmetic on amounts happens in this repo."""
    return f"${cents // 100}.{cents % 100:02d}"


class HubRuntime:
    def __init__(self, rt: "Runtime", client: HubClient):
        self.rt = rt
        self.client = client
        self._menu: tuple[str, HubMenu] | None = None
        self._status: tuple[float, dict] | None = None
        self._sent = threading.local()
        self._clock = time.monotonic

    @property
    def create_sent(self) -> dict | None:
        """What this thread's tool call has sent to the hub as a create (it may be stored there), until
        the call's record of it is committed. Runtime.run_tool reads it when that record is lost."""
        return getattr(self._sent, "info", None)

    @create_sent.setter
    def create_sent(self, info: dict | None) -> None:
        self._sent.info = info

    # ------------------------------------------------------------------ hub reads
    def menu(self) -> HubMenu:
        """The published menu, parsed once per version. Raises HubUnavailable with no menu at all."""
        schema = self.client.menu_schema()
        version = str(schema.get("menuVersionId", ""))
        if self._menu is None or self._menu[0] != version:
            self._menu = (version, HubMenu.from_schema(schema))
        return self._menu[1]

    def status(self, fresh: bool = False) -> dict:
        if not fresh and self._status and time.monotonic() - self._status[0] < STATUS_SECONDS:
            return self._status[1]
        answer = self.client.status()
        self._status = (time.monotonic(), answer)
        return answer

    def system_prompt(self) -> str:
        menu = self.menu()

        version, playbook = self.rt.current_playbook()

        def build() -> str:
            # The published playbook (or the built-in one), the hub's menu, then the rules in code,
            # which no playbook can remove.
            return "\n\n".join(p for p in (playbook.strip(), menu.build_menu_card(), HUB_TOOL_RULES) if p)
        return self.rt._cached(f"hub-prompt:{menu.version_id}:{version}", build)

    # ------------------------------------------------------------------ session
    def session_start(self) -> dict:
        """What a new call needs from the hub, or why the call must go to a person."""
        try:
            status = self.status(fresh=True)
            prompt = self.system_prompt()
        except HubError as exc:
            logger.warning("hub not usable at call start: %s", getattr(exc, "code", type(exc).__name__))
            return {"action": "transfer", "reason": "store_offline"}
        if status.get("status") == "NOT_READY":
            # The shop's system is silent or paused (not closed for the night): the shop may well be
            # open, so the caller goes to a person, never "call back" (owner, 2026-11-23).
            logger.warning("shop system not ready at call start; transferring")
            return {"action": "transfer", "reason": "store_offline"}
        out = {"system_prompt": prompt, "tools": hub_tool_specs()}
        if not status.get("acceptingOrders", False):
            message = str(status.get("message", "We can't take phone orders right now."))
            out["store_closed"] = True
            out["store_message"] = message
            out["system_prompt"] = (prompt + "\n\n# Right now\nThe shop is not taking phone orders. Tell the "
                                    f"caller exactly this and do not take an order: \"{message}\"")
        return out

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def lines(draft: OrderDraft) -> list[HubLine]:
        return [HubLine.model_validate(x) for x in draft.hub_items]

    @staticmethod
    def _store(draft: OrderDraft, lines: list[HubLine]) -> None:
        draft.hub_items = [line.model_dump(mode="json") for line in lines]

    def _fulfillment(self, draft: OrderDraft) -> dict:
        status = self.status()
        return hub_cart.to_hub_fulfillment(
            draft.fulfillment.order_type or "PICKUP", draft.fulfillment.requested_time, draft.order_instructions,
            now_iso=status["now"], time_zone=status["timeZone"])

    def _quote(self, draft: OrderDraft, lines: list[HubLine]) -> tuple[dict, dict, dict]:
        """(cart, fulfillment, the hub's quote). Hub trouble becomes a tool error the agent can act on."""
        try:
            cart = hub_cart.to_hub_cart(lines, no_ranch=draft.no_ranch)
            fulfillment = self._fulfillment(draft)
            return cart, fulfillment, self.client.quote(fulfillment, cart)
        except hub_cart.CartError as exc:
            raise _tool_error("invalid_item", exc.message, problems=[
                {"line_id": exc.line_id, "problem": exc.code, "ask": exc.message, "choices": []}]) from exc
        except HubError as exc:
            raise self._as_tool_error(exc) from exc

    def tool_error(self, exc: Exception):
        """A hub or cart failure that escaped a tool, as a tool error; None for anything else."""
        if isinstance(exc, HubError):
            return self._as_tool_error(exc)
        if isinstance(exc, hub_cart.CartError):
            return _tool_error("invalid_item", exc.message)
        return None

    @staticmethod
    def _as_tool_error(exc: HubError):
        code = getattr(exc, "code", "")
        # Through the ordering service (docs/POS_INTEGRATION.md "Through the relay"): the shop's hub
        # did not take the order in time and it was withdrawn. Nothing was placed: that is certain.
        if code in ("AI_ORDER_NOT_PLACED", "AI_STORE_OFFLINE"):
            return _tool_error("store_offline", "the shop's system did not take the order; nothing was placed",
                               action="transfer", say=OFFLINE_SAY, say_es=OFFLINE_SAY_ES)
        if code == "AI_ORDER_PRICE_CHANGED":
            return _tool_error("replay_mismatch", "the shop's price for this order changed; nothing was placed. "
                                                  "Call validate_order and read the new total back")
        if isinstance(exc, HubUnavailable):
            return _tool_error("store_offline", "the shop's system can't be reached; nothing was placed",
                               action="transfer", say=OFFLINE_SAY, say_es=OFFLINE_SAY_ES)
        if isinstance(exc, HubRateLimited):
            return _tool_error("busy", "the shop's system is busy; wait a moment and try once more, "
                                       "or offer a team member")
        if code == "AI_ORDER_TOO_LARGE":
            return _tool_error("large_order", "this order is larger than the automated assistant may take; "
                                              "transfer to a team member", action="transfer")
        if code == "AI_FULFILLMENT_NOT_SUPPORTED":
            return _tool_error("order_type_not_available", PICKUP_ONLY)
        if code in ("AI_ORDER_SENT", "AI_ORDER_IN_REVIEW", "AI_ORDER_CANCELLED", "ORDER_REVISION_CONFLICT"):
            return _tool_error("order_locked", "the team already has this order; changes go through a team member",
                               action="transfer")
        # Anything else is our own mistake (a refused field, a bad key): never guess, hand over.
        logger.error("hub refused a request: %s", code or type(exc).__name__)
        return _tool_error("shop_system_error", "the shop's system refused the request; transfer to a team member",
                           action="transfer")

    @staticmethod
    def _describe(quote: dict, lines: list[HubLine]) -> list[dict]:
        """One description per line, in the hub's own words (kitchen names), no prices."""
        out = []
        for ours, q in zip(lines, quote.get("lines", [])):
            kitchen = q.get("kitchen", {})
            name = kitchen.get("name") or f"{q.get('variantName', '')} {q.get('itemName', '')}".strip()
            # Ticket words as the kitchen will read them ("NO BLACK OLIVES", "XTRA Pepperoni").
            mods = [mod.get("label", "") + ("" if mod.get("portion", "WHOLE") == "WHOLE" else f" ({mod['portion']})")
                    for mod in kitchen.get("modifiers", [])]
            text = f"{q.get('quantity', 1)}x {name}"
            if mods:
                text += ": " + ", ".join(mods)
            if kitchen.get("note"):
                text += f" [{kitchen['note']}]"
            out.append({"line_id": ours.line_id, "description": text})
        return out

    @staticmethod
    def _free(quote: dict) -> list[str]:
        return [f"{c['quantity']} {c['label']}" for c in quote.get("complimentary", [])
                if c.get("quantity", 0) > 0 and not c.get("declined")]

    def _remember(self, draft: OrderDraft, lines: list[HubLine], quote: dict) -> dict:
        """Keep what the hub last said, for the dashboard and for the tool's answer."""
        described = self._describe(quote, lines)
        draft.hub.update(lines=described, free=self._free(quote), total_cents=quote.get("totalCents"),
                         subtotal_cents=quote.get("subtotalCents"), tax_cents=quote.get("taxCents"),
                         menu_version_id=quote.get("menuVersionId", ""))
        answer = {"items": described, "free": self._free(quote)}
        left_off = hub_cart.order_warnings(quote)
        if left_off:  # e.g. a sold-out topping the hub left off: tell the caller now
            answer["quote_warnings"] = left_off
        return answer

    def _local_limits(self, draft: OrderDraft, lines: list[HubLine], line: HubLine | None) -> None:
        st = self.rt.settings
        if len(lines) > st.max_lines_per_order:
            raise _tool_error("too_many_lines", "order is too large for the AI", action="transfer")
        if line is not None:
            if line.quantity > st.max_quantity_per_line:
                raise _tool_error("large_order", f"more than {st.max_quantity_per_line} of one item needs a team "
                                                 "member", action="transfer")
            problems = [f.as_dict() for f in check_text(line.instructions, "instructions", 140, line.line_id)]
            if problems:
                raise _tool_error("invalid_item", "item not added", problems=problems)
            # The note prints on the kitchen ticket: never a phone or card number (before any quote).
            if has_long_number(line.instructions):
                raise _tool_error("note_has_number", NOTE_HAS_NUMBER)
        menu = self.menu()
        pizzas = sum(x.quantity for x in lines if menu.is_pizza(x.item_id))
        if pizzas > st.max_pizzas_per_order:
            raise _tool_error("large_order", f"{pizzas} pizzas exceeds the AI limit; transfer to staff",
                              action="transfer")

    def _checked(self, draft: OrderDraft, lines: list[HubLine], line: HubLine, verb: str) -> dict:
        """Quote the order with `line` in it. Problems on that line refuse the change; others are warnings."""
        self._local_limits(draft, lines, line)
        _, _, quote = self._quote(draft, lines)
        if quote.get("ok"):
            return {"warnings": [], **self._remember(draft, lines, quote)}
        problems = hub_cart.clarifications_for_agent(quote.get("clarifications", []), lines)
        mine = [p for p in problems if p.get("line_id") == line.line_id]
        if mine:
            raise _tool_error("invalid_item", f"{verb}; ask the caller and call the tool again", problems=mine)
        return {"warnings": problems, "items": draft.hub.get("lines", []), "free": draft.hub.get("free", [])}

    # ------------------------------------------------------------------ tools
    def t_find_menu_candidates(self, s, order, draft, a, cs) -> dict:
        try:
            cands = self.menu().find_candidates(a.query, a.kind, a.item_id)
        except HubError as exc:
            raise self._as_tool_error(exc) from exc
        # Close scores count as a tie: "combo" fits five items within a few hundredths.
        top = [c for c in cands if cands[0]["score"] - c["score"] <= 0.05] if cands else []
        return {"candidates": cands, "ambiguous": len(top) > 1,
                "hint": "ask the caller to choose" if len(top) > 1 else ""}

    def t_get_valid_options(self, s, order, draft, a, cs) -> dict:
        try:
            menu = self.menu()
        except HubError as exc:
            raise self._as_tool_error(exc) from exc
        if menu.item(a.item_id) is None:
            raise _tool_error("unknown_item", f"{a.item_id} is not on the menu; use find_menu_candidates")
        try:
            return menu.valid_options(a.item_id, a.size_id)
        except KeyError:
            raise _tool_error("unknown_size", f"{a.item_id} has no size {a.size_id}; call again without size_id "
                                              "to see its sizes") from None

    def t_add_item(self, s, order, draft, a, cs) -> dict:
        self.rt._require_editable(draft)
        line = HubLine(**{**a.model_dump(), "instructions": one_line(a.instructions)})
        lines = self.lines(draft) + [line]
        result = self._checked(draft, lines, line, "item not added")
        self._store(draft, lines)
        draft.confirmations.replay_token = ""
        self.rt._save(s, order, draft, "agent", "agent", "add_item", {"line_id": line.line_id})
        return {"line_id": line.line_id, **result}

    def t_update_item(self, s, order, draft, a, cs) -> dict:
        self.rt._require_editable(draft)
        lines = self.lines(draft)
        idx = next((n for n, x in enumerate(lines) if x.line_id == a.line_id), None)
        if idx is None:
            raise _tool_error("unknown_line", f"no line {a.line_id}")
        changes = {k: v for k, v in a.model_dump(exclude={"line_id"}).items() if v is not None}
        if "instructions" in changes:
            changes["instructions"] = one_line(changes["instructions"])
        try:
            lines[idx] = HubLine.model_validate({**lines[idx].model_dump(), **changes})
        except ValidationError as exc:
            raise _tool_error("invalid_arguments", str(exc.errors()[0].get("msg", "invalid"))) from exc
        result = self._checked(draft, lines, lines[idx], "change not applied")
        self._store(draft, lines)
        draft.confirmations.replay_token = ""
        self.rt._save(s, order, draft, "agent", "agent", "update_item",
                      {"line_id": a.line_id, "fields": sorted(changes)})
        return {"line_id": a.line_id, **result}

    def t_remove_item(self, s, order, draft, a, cs) -> dict:
        self.rt._require_editable(draft)
        lines = self.lines(draft)
        kept = [x for x in lines if x.line_id != a.line_id]
        if len(kept) == len(lines):
            raise _tool_error("unknown_line", f"no line {a.line_id}")
        self._store(draft, kept)
        draft.confirmations.replay_token = ""
        summary = {"items": [], "free": []}
        if kept:
            _, _, quote = self._quote(draft, kept)
            if quote.get("ok"):
                summary = self._remember(draft, kept, quote)
            else:
                summary = {"items": [x for x in draft.hub.get("lines", []) if x["line_id"] != a.line_id],
                           "free": [], "warnings": hub_cart.clarifications_for_agent(
                               quote.get("clarifications", []), kept)}
        draft.hub.update(lines=summary["items"], free=summary["free"])
        self.rt._save(s, order, draft, "agent", "agent", "remove_item", {"line_id": a.line_id})
        return summary

    def t_set_fulfillment(self, s, order, draft, a, cs) -> dict:
        self.rt._require_editable(draft)
        if a.order_type is not None and a.order_type != "PICKUP":
            raise _tool_error("order_type_not_available", PICKUP_ONLY)
        f = draft.fulfillment
        if a.order_type is not None:
            f.order_type = a.order_type
        if a.requested_time is not None:
            if not TIME_RE.match(a.requested_time.upper()):
                raise _tool_error("bad_time", "requested time must be ASAP or HH:MM (24h); ask the caller for "
                                              "a clock time")
            status = self.status()
            try:
                hub_cart.to_hub_fulfillment("PICKUP", a.requested_time.upper(), "", now_iso=status["now"],
                                            time_zone=status["timeZone"])
            except hub_cart.CartError as exc:
                raise _tool_error("bad_time", exc.message) from exc
            f.requested_time = a.requested_time.upper()
        if a.tender is not None:
            if a.tender != "PAY_AT_PICKUP":
                raise _tool_error("tender_not_accepted", "phone orders are paid at pickup")
            f.tender = a.tender
        if a.order_instructions is not None:
            text = one_line(a.order_instructions)
            if has_long_number(text):  # it prints on the kitchen ticket and is read back
                raise _tool_error("note_has_number", NOTE_HAS_NUMBER)
            try:
                hub_cart.check_note(draft.customer.first_name, text)
            except hub_cart.CartError as exc:
                raise _tool_error("note_too_long", exc.message) from exc
            draft.order_instructions = text
        if a.no_ranch is not None:
            draft.no_ranch = a.no_ranch
        draft.confirmations.replay_token = ""
        self.rt._save(s, order, draft, "agent", "agent", "set_fulfillment", {})
        return {"order_type": f.order_type, "requested_time": f.requested_time, "tender": f.tender}

    def _order_findings(self, draft: OrderDraft, lines: list[HubLine]) -> list[dict]:
        """What this repo still checks itself: the details a person gives, never the menu."""
        import re
        out: list[dict] = []

        def add(code: str, message: str, **extra):
            out.append({"code": code, "message": message, "blocking": True, **extra})
        if not lines:
            add("empty_order", "no items yet")
        ful, cust, conf = draft.fulfillment, draft.customer, draft.confirmations
        if ful.order_type is None:
            add("fulfillment_missing", "confirm this is for carryout")
        elif ful.order_type != "PICKUP":
            add("order_type_not_available", PICKUP_ONLY, transfer=True)
        if not TIME_RE.match(ful.requested_time):
            add("bad_time", "requested time must be ASAP or HH:MM")
        if not cust.first_name.strip():
            add("name_missing", "ask for a name for the order")
        if not re.fullmatch(r"\d{10}", cust.phone):
            add("phone_invalid", "need a 10-digit callback number")
        elif not conf.phone_confirmed:
            add("phone_unconfirmed", "read the phone number back and confirm it")
        for fld, val, mx in (("first name", cust.first_name, 40), ("order instructions", draft.order_instructions, 500)):
            out += [f.as_dict() for f in check_text(val, fld, mx)]
        # Also caught when given; checked again for a draft saved before those checks existed.
        if has_digit(cust.first_name):
            add("invalid_name", NAME_HAS_DIGIT)
        if has_long_number(draft.order_instructions) or any(has_long_number(x.instructions) for x in lines):
            add("note_has_number", NOTE_HAS_NUMBER)
        try:
            hub_cart.check_note(cust.first_name, draft.order_instructions)
        except hub_cart.CartError as exc:
            add("note_too_long", exc.message)
        return out

    def _replay(self, draft: OrderDraft, lines: list[HubLine]) -> tuple[str, str, dict, dict, dict, dict]:
        """(text, token, cart, caller, fulfillment, quote) for an order the hub can price."""
        cart, fulfillment, quote = self._quote(draft, lines)
        caller = hub_cart.to_hub_caller(draft.customer.first_name, draft.customer.phone)
        if not quote.get("ok"):
            return "", "", cart, caller, fulfillment, quote
        text = hub_cart.replay_from_quote(
            quote, order_type=draft.fulfillment.order_type, requested_time=draft.fulfillment.requested_time,
            first_name=draft.customer.first_name.strip(), phone_last4=draft.customer.phone[-4:],
            no_ranch=draft.no_ranch, estimate=self.menu().status != "verified")
        note = draft.order_instructions.strip()
        if note:
            # The kitchen will see this note (an allergy, say): the caller must hear it back too.
            text += f' With the note: "{note}".'
        return text, hub_cart.replay_token(cart, caller, fulfillment, quote), cart, caller, fulfillment, quote

    def _price(self, quote: dict) -> dict:
        total = money(quote["totalCents"])
        if self.menu().status == "verified":
            return {"status": "final", "total": total, "say": f"Say it comes to {total} with tax."}
        return {"status": "estimate", "total": total,
                "say": f"Say the estimated total is {total} with tax, and the team will confirm the final total."}

    def t_validate_order(self, s, order, draft, a, cs) -> dict:
        lines = self.lines(draft)
        blocking = self._order_findings(draft, lines)
        out = {"ready": False, "blocking": blocking, "warnings": [],
               "transfer_suggested": any(b.get("transfer") for b in blocking)}
        if blocking:
            return out
        self._local_limits(draft, lines, None)
        text, token, _, _, _, quote = self._replay(draft, lines)
        if not quote.get("ok"):
            out["blocking"] = hub_cart.clarifications_for_agent(quote.get("clarifications", []), lines)
            return out
        out["ready"] = True
        if draft.status == S.DRAFT:
            summary = self._remember(draft, lines, quote)
            # The read-back happens after this call, so the caller's yes must come after this count:
            # every check starts the wait again (a second check after a yes means a second read-back).
            draft.confirmations.replay_turn = draft.confirmations.caller_turn
            draft.confirmations.replay_token = token
            self.rt._save(s, order, draft, "agent", "agent", "validated", {"token": token})
            out.update(replay_text=text, replay_token=token, price=self._price(quote), free=summary["free"],
                       instruction="Read replay_text to the caller and ask for a clear yes before "
                                   "submit_for_review.")
        return out

    def t_get_price_quote(self, s, order, draft, a, cs) -> dict:
        lines = self.lines(draft)
        if not lines:
            return {"status": "unavailable", "say": "There is nothing on the order yet."}
        _, _, quote = self._quote(draft, lines)
        if not quote.get("ok"):
            return {"status": "unavailable", "say": "I can't give a price until the order is complete.",
                    "problems": hub_cart.clarifications_for_agent(quote.get("clarifications", []), lines)}
        return self._price(quote)

    def t_submit_for_review(self, s, order, draft, a, cs) -> dict:
        self.rt._require_editable(draft)
        began = self._clock()
        lines = self.lines(draft)
        blocking = self._order_findings(draft, lines)
        if blocking:
            raise _tool_error("not_ready", "order is not valid; call validate_order", blocking=blocking)
        _, token, cart, caller, fulfillment, quote = self._replay(draft, lines)
        if not quote.get("ok"):
            raise _tool_error("not_ready", "order is not valid; call validate_order",
                              blocking=hub_cart.clarifications_for_agent(quote.get("clarifications", []), lines))
        # The token covers the order, the caller, the total and the menu version: a price or menu
        # change since the read-back voids the caller's yes.
        if not draft.confirmations.replay_token or a.replay_token != token or draft.confirmations.replay_token != token:
            raise _tool_error("replay_mismatch", "the order or its total changed, or it was not replayed; "
                                                 "validate and read it back again")
        # The caller's yes must be a real caller turn: the voice worker counts caller utterances and
        # sends the count with every tool call. With no utterance since the last check there is nothing
        # the caller could have agreed to, whatever the model wrote as their words. (Whether the
        # utterance was a yes is the model's judgement.) Only a test call (the simulator channel) may
        # count no turns at all; a phone call whose worker sends no count is refused.
        now, at_replay = draft.confirmations.caller_turn, draft.confirmations.replay_turn
        uncounted = now is None and at_replay is None and cs.channel == "simulator"
        if not uncounted and (now is None or at_replay is None or now <= at_replay):
            raise _tool_error("consent_missing", "the caller has not answered since the read-back; call "
                                                 "validate_order, read the order back, and wait for their yes")
        # Kept as the caller said it, except a phone or card number in it ("yes, my number is ...").
        consent = redact_numbers(a.consent_utterance.strip())
        if len(consent) < 2:
            raise _tool_error("consent_missing", "record the caller's actual words of agreement")

        # The shop may have closed or paused since the call began.
        status = self.status(fresh=True)
        if status.get("status") == "NOT_READY":  # silent or paused, not closed: a person takes over
            raise _tool_error("store_offline", "the shop's system can't take the order; nothing was placed",
                              action="transfer", say=OFFLINE_SAY, say_es=OFFLINE_SAY_ES)
        if not status.get("acceptingOrders", False):
            message = str(status.get("message", "We can't take phone orders right now."))
            raise _tool_error("store_closed", "the shop is not taking phone orders right now; tell the caller",
                              say=message)

        # A test call if the call began in a test mode, or the AI was switched to one since: an admin
        # who turns on shadow or test-only mid-call must not get a real order from that call.
        test_modes = (AIMode.SHADOW.value, AIMode.TEST_ONLY.value)
        live_mode = s.get(m.Setting, "ai_mode")
        test_call = (cs.mode in test_modes or cs.channel == "simulator"
                     or (live_mode is not None and live_mode.value in test_modes))
        send = not test_call or self.rt.settings.hub_test_orders
        if not send and cs.mode not in test_modes and cs.channel != "simulator":
            # A real caller on a call that began live: nothing will be sent, so never say "sent".
            raise _tool_error("ai_test_mode", "the AI was switched to a test mode; nothing was placed; "
                                              "transfer to a team member", action="transfer", say=SWITCHED_SAY, say_es=SWITCHED_SAY_ES)
        external_id = f"call-{cs.id}"
        if send:
            if self._clock() - began > self.rt.settings.hub_submit_preflight_seconds:
                # The shop's system is answering too slowly for the send to finish while the caller's
                # line still waits for it. Nothing has been sent: that is certain.
                raise _tool_error("store_offline", "the shop's system is too slow to take the order now; "
                                                   "nothing was placed", action="transfer", say=OFFLINE_SAY,
                                  say_es=OFFLINE_SAY_ES)
            # From here on the hub may hold an order. Whatever happens next is RETURNED, not raised, so
            # the record of it is committed: an order on the hub always has its trace here, and the
            # order is locked so the same call id is never sent again with a different cart.
            self.create_sent = {"external_id": external_id, "status": "UNKNOWN", "consent": consent}
            try:
                made = self.client.create(external_id, caller, fulfillment, cart)
            except HubNotPriceable as exc:  # definite: the hub stored nothing
                self.create_sent = None
                raise _tool_error("not_ready", "the shop's system could not price the order as it stands",
                                  blocking=hub_cart.clarifications_for_agent(exc.clarifications, lines)) from exc
            except HubError as exc:
                code = getattr(exc, "code", "")
                # The ordering service says outright when nothing was stored (AI_STORE_OFFLINE: the
                # shop is not reachable) even though it answers with a 5xx; every other silence or
                # server error on a create is unknown, and so is AI_ORDER_UNCONFIRMED by name.
                unknown = (isinstance(exc, HubUnavailable) and code != "AI_STORE_OFFLINE") or code in (
                    "IDEMPOTENCY_IN_PROGRESS", "AI_ORDER_UNCONFIRMED")
                if not unknown:  # a definite refusal: the hub stored nothing
                    self.create_sent = None
                    raise self._as_tool_error(exc) from exc
                # No answer to a create: the hub may or may not have the order. Never say "nothing was
                # placed" and never say "sent": a person checks the POS.
                return self._needs_staff(s, order, draft, cs, consent, "hub_create_unconfirmed",
                                         external_id=external_id, status="UNKNOWN")
            self.create_sent = {"external_id": external_id, "order_id": str(made.get("orderId", "")),
                                "revision": made.get("revision"), "status": str(made.get("status", "")),
                                "consent": consent}
            try:
                answered = made.get("quote") or {}
                agreed = (made.get("status") == "WAITING_FOR_STAFF"
                          and answered.get("totalCents") == quote.get("totalCents") and made.get("orderId"))
                if not agreed:
                    raise ValueError("the hub's order is not what the caller agreed to")
                hub_cart.apply_hub_line_ids(lines, answered.get("lines", []))
                self._store(draft, lines)
                draft.hub.update(order_id=made["orderId"], revision=made.get("revision"), status=made["status"],
                                 external_id=external_id)
                self._remember(draft, lines, answered)
            except Exception as exc:  # noqa: BLE001 - the hub has an order: keep the trace whatever went wrong
                # Stored on the hub, but not what the caller agreed to (a replay of an older request, a
                # total that moved between the quote and the create) or an answer we could not read.
                logger.error("hub order needs a person: %s", type(exc).__name__)
                self.create_sent = {**(self.create_sent or {}), "mismatch": True}
                return self._needs_staff(s, order, draft, cs, consent, "hub_order_differs",
                                         external_id=external_id, order_id=str(made.get("orderId", "")),
                                         revision=made.get("revision"), status=str(made.get("status", "")),
                                         mismatch=True)
        else:
            draft.hub.update(status="NOT_SENT_TEST_CALL", external_id=external_id)
            self._remember(draft, lines, quote)

        draft.confirmations.consent_utterance = consent
        draft.pos_order_id = self.rt._next_pos_order_id(s, order.id)
        order.pos_order_id = draft.pos_order_id
        self.rt._save(s, order, draft, "agent", "agent", "customer_confirmed", {"consent": consent},
                      to=S.CUSTOMER_CONFIRMED)
        self.rt._save(s, order, draft, "system", "system", "sent_to_hub" if send else "test_call_not_sent",
                      {"shadow": test_call, "hub_order_id": draft.hub.get("order_id", ""),
                       "hub_revision": draft.hub.get("revision")}, to=S.PENDING_REVIEW)
        cs.outcome = "submitted"
        return {"status": draft.status.value, "say": customer_message(draft.status),
                "reference": draft.customer.first_name.strip()}

    def _needs_staff(self, s, order, draft: OrderDraft, cs, consent: str, action: str, **hub) -> dict:
        """The hub may hold this order but we cannot vouch for it. Record that, lock the order, and hand
        the caller to a person. Returned as a tool answer (not raised) so the record is committed."""
        draft.hub.update(hub)
        draft.confirmations.consent_utterance = consent
        self.rt._save(s, order, draft, "agent", "agent", "customer_confirmed", {"consent": consent},
                      to=S.CUSTOMER_CONFIRMED)
        self.rt._save(s, order, draft, "system", "system", "hub_create_started", {}, to=S.POS_QUEUED)
        self.rt._save(s, order, draft, "system", "system", "hub_create_sent", {}, to=S.POS_SENT)
        self.rt._save(s, order, draft, "system", "system", action,
                      {"hub_order_id": draft.hub.get("order_id", ""), "external_id": draft.hub.get("external_id", "")},
                      to=S.POS_UNCERTAIN)
        cs.outcome = "needs_staff"
        return {"ok": False, "error": "order_needs_staff", "action": "transfer", "say": UNSURE_SAY, "say_es": UNSURE_SAY_ES,
                "message": "the shop may already have this order but it could not be confirmed; transfer to a "
                           "team member now and do not take the order again"}
