"""Runtime: call sessions, tool execution and staff actions. The menu, prices and the order itself
live on the Cassidy's POS hub (app/hub/runtime.py, docs/POS_INTEGRATION.md)."""

from __future__ import annotations

import logging
import copy
import re
import weakref
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from pydantic import ValidationError
from sqlalchemy import func, or_, select

from app.config import AIMode, Settings
from app.db import models as m
from app.db.session import db, init_engine
from app.hub.tools import HUB_TOOLS
from app.orders.checks import NAME_HAS_DIGIT, has_digit
from app.orders.models import Customer, OrderDraft, OrderStatus as S
from app.orders.state import EDITABLE_BY_AGENT, TERMINAL, TransitionError, check_transition, customer_message

STORE_TZ = ZoneInfo("America/Los_Angeles")
# The hub's description of a line ends with the line's note in brackets (HubRuntime._describe).
_LINE_NOTE = re.compile(r" \[.*\]\Z", re.S)
# Keys of an order event's data that hold the caller's own words (submit_for_review, request_human).
_CALLER_WORDS = ("consent", "reason")


class ToolError(Exception):
    def __init__(self, code: str, message: str, **extra):
        super().__init__(message)
        self.code, self.message, self.extra = code, message, extra


class PlaybookRefused(Exception):
    """A playbook that cannot be published; `problems` are sentences for the person publishing."""

    def __init__(self, problems: list[str]):
        super().__init__("; ".join(problems))
        self.problems = problems


logger = logging.getLogger("cassidys.service")
RATE_EVENT = "toolcall"  # one per tool call, written before the call runs (the rate limit counts these)
REQUEST_HUMAN_SAY = "One moment, I'll get a team member for you."
REQUEST_HUMAN_SAY_ES = "Un momento, le comunico con alguien del equipo."
_DIGIT_NAMES = "zero one two three four five six seven eight nine".split()
_DIGIT_NAMES_ES = "cero uno dos tres cuatro cinco seis siete ocho nueve".split()


def spoken_phone(digits: str, spanish: bool = False) -> str:
    """A 10-digit number as the agent reads it back: "eight three one, five five five, zero one four two".
    The code spells it out so the model never turns digits into words itself (it gets them wrong)."""
    names = _DIGIT_NAMES_ES if spanish else _DIGIT_NAMES
    words = [names[int(d)] for d in digits]
    return ", ".join(" ".join(g) for g in (words[:3], words[3:6], words[6:]))


def _err(code: str, message: str, **extra) -> dict:
    return {"ok": False, "error": code, "message": message, **extra}


class Runtime:
    def __init__(self, settings: Settings, hub_transport=None):
        self.settings = settings
        # The Cassidy's POS hub. None until HUB_BASE_URL and HUB_API_KEY are set: calls are then
        # refused (hub_not_configured). `hub_transport` is an httpx transport for tests (a fake hub).
        self.hub = None
        if settings.hub_base_url and settings.hub_api_key:
            from app.hub.client import HubClient
            from app.hub.runtime import HubRuntime
            self.hub = HubRuntime(self, HubClient(settings.hub_base_url, settings.hub_api_key,
                                                  timeout=settings.hub_timeout_seconds,
                                                  create_timeout=settings.hub_create_timeout_seconds, retries=1,
                                                  transport=hub_transport))
        # Per-call lock for this process (SQLite ignores row locks). Weak values: a lock disappears when
        # no request holds it, so finished calls don't accumulate. Postgres row locks cover other instances.
        self._locks: weakref.WeakValueDictionary[str, threading.Lock] = weakref.WeakValueDictionary()
        self._locks_guard = threading.Lock()
        self._cache: dict[str, tuple[float, object]] = {}
        init_engine(settings.database_url)

    def _session_lock(self, sid: str) -> threading.Lock:
        with self._locks_guard:
            lock = self._locks.get(sid)
            if lock is None:
                lock = threading.Lock()
                self._locks[sid] = lock
            return lock

    CACHE_SECONDS = 30.0

    def _cached(self, key: str, build):
        """Short-lived cache for data that changes rarely (the agent prompt). Other server instances pick
        changes up within CACHE_SECONDS."""
        hit = self._cache.get(key)
        if hit and time.monotonic() - hit[0] < self.CACHE_SECONDS:
            return hit[1]
        value = build()
        self._cache[key] = (time.monotonic(), value)
        return value

    # ------------------------------------------------------------------ setup
    def startup(self, create_schema: bool) -> None:
        """Schema + bootstrap. On Postgres, an advisory lock makes concurrent cold starts take turns."""
        from sqlalchemy import text

        from app.db.session import _engine
        if create_schema and self._schema_ready():
            create_schema = False  # warm database: skip the table inspection round trips on every cold start
        if _engine.dialect.name != "postgresql":
            if create_schema:
                self.create_schema()
            self.bootstrap()
            return
        with _engine.connect() as conn:
            conn.execute(text("SELECT pg_advisory_lock(73150)"))
            try:
                if create_schema:
                    self.create_schema()
                self.bootstrap()
            finally:
                conn.execute(text("SELECT pg_advisory_unlock(73150)"))
                conn.commit()

    @staticmethod
    def _schema_ready() -> bool:
        from sqlalchemy import inspect

        from app.db.session import _engine
        try:
            return inspect(_engine).has_table("pos_order_sequence")  # newest table: present => schema current
        except Exception:
            return False

    def create_schema(self) -> None:
        """Development/test only. Production runs `alembic upgrade head`."""
        from app.db.session import _engine
        m.Base.metadata.create_all(_engine)

    def bootstrap(self) -> None:
        # Rows other builds left behind (pos_mode, greeting, bridge_status) are never read.
        with db() as s:
            for key, value in (("ai_mode", self.settings.ai_mode.value), ("hub_greeting", self.settings.hub_greeting)):
                if s.get(m.Setting, key) is None:
                    s.add(m.Setting(key=key, value=value))

    def setting(self, key: str) -> str:
        with db() as s:
            row = s.get(m.Setting, key)
            return row.value if row else ""

    def set_setting(self, key: str, value: str, actor: str, role: str) -> None:
        if key == "ai_mode":
            AIMode(value)
        with db() as s:
            row = s.get(m.Setting, key) or m.Setting(key=key, value="")
            row.value, row.updated_by = value, actor
            s.merge(row)
            s.add(m.AuditLog(actor=actor, role=role, action=f"set:{key}", data={"value": value}))

    # --------------------------------------------------------------- playbook
    # How the assistant talks. Drafted and published from the dashboard (admin), versioned, never a
    # deploy. The safety rules (app/hub/prompts.py) are code and are added after it on every call.
    PLAYBOOK_MIN_CHARS, PLAYBOOK_MAX_CHARS = 200, 20000
    _DRAFT_KEY = "playbook_draft"

    def _default_playbook(self) -> str:
        path = self.settings.hub_playbook_path
        return path.read_text() if path.exists() else ""

    def playbook_problems(self, text: str) -> list[str]:
        problems = []
        n = len(text.strip())
        if n < self.PLAYBOOK_MIN_CHARS:
            problems.append(f"The text is too short ({n} characters; at least {self.PLAYBOOK_MIN_CHARS}).")
        if n > self.PLAYBOOK_MAX_CHARS:
            problems.append(f"The text is too long ({n} characters; at most {self.PLAYBOOK_MAX_CHARS}). "
                            "A long text makes the assistant slower on every reply.")
        if any(ord(c) < 32 and c not in "\n\t" or ord(c) == 127 for c in text.replace("\r\n", "\n")):
            problems.append("The text holds a character that cannot be shown (a control character). "
                            "Paste it again as plain text.")
        return problems

    def current_playbook(self) -> tuple[int, str]:
        """(version, text) in use: the latest published one, else version 0, the built-in text."""
        def load():
            with db() as s:
                row = s.scalar(select(m.PlaybookVersion).order_by(m.PlaybookVersion.version.desc()).limit(1))
                return (row.version, row.text) if row else (0, self._default_playbook())
        return self._cached("playbook", load)

    @staticmethod
    def _playbook_row(row: m.PlaybookVersion) -> dict:
        return {"version": row.version, "text": row.text, "note": row.note, "published_by": row.published_by,
                "published_at": row.published_at.isoformat()}

    def playbook_state(self) -> dict:
        with db() as s:
            rows = list(s.scalars(select(m.PlaybookVersion).order_by(m.PlaybookVersion.version.desc()).limit(30)))
            draft = s.get(m.Setting, self._DRAFT_KEY)
            if rows:
                published = {**self._playbook_row(rows[0]), "is_default": False}
            else:
                published = {"version": 0, "text": self._default_playbook(), "note": "", "published_by": "",
                             "published_at": None, "is_default": True}
            return {"published": published,
                    "draft": None if draft is None else {"text": draft.value, "updated_by": draft.updated_by,
                                                         "updated_at": draft.updated_at.isoformat()},
                    "history": [{k: v for k, v in {**self._playbook_row(r), "chars": len(r.text)}.items()
                                 if k != "text"} for r in rows],
                    "limits": {"min_chars": self.PLAYBOOK_MIN_CHARS, "max_chars": self.PLAYBOOK_MAX_CHARS}}

    def playbook_version(self, version: int) -> dict | None:
        with db() as s:
            row = s.get(m.PlaybookVersion, version)
            return None if row is None else self._playbook_row(row)

    def save_playbook_draft(self, text: str, actor: str, role: str) -> dict:
        text = text.replace("\r\n", "\n")
        with db() as s:
            row = s.get(m.Setting, self._DRAFT_KEY) or m.Setting(key=self._DRAFT_KEY, value="")
            row.value, row.updated_by = text, actor
            row = s.merge(row)
            s.add(m.AuditLog(actor=actor, role=role, action="playbook:draft", data={"chars": len(text)}))
            s.flush()
            s.refresh(row)
            draft = {"text": row.value, "updated_by": row.updated_by, "updated_at": row.updated_at.isoformat()}
        return {"ok": True, "draft": draft, "problems": self.playbook_problems(text)}

    def discard_playbook_draft(self, actor: str, role: str) -> dict:
        with db() as s:
            row = s.get(m.Setting, self._DRAFT_KEY)
            if row is not None:
                s.delete(row)
                s.add(m.AuditLog(actor=actor, role=role, action="playbook:discard_draft", data={}))
        return {"ok": True}

    def _publish(self, s, text: str, note: str, actor: str, role: str, action: str, **data) -> int:
        problems = self.playbook_problems(text)
        if problems:
            raise PlaybookRefused(problems)
        latest = s.scalar(select(func.max(m.PlaybookVersion.version))) or 0
        version = latest + 1  # the primary key refuses two publishes of the same number
        s.add(m.PlaybookVersion(version=version, text=text.strip(), note=note.strip()[:200], published_by=actor))
        s.add(m.AuditLog(actor=actor, role=role, action=action, data={"version": version, **data}))
        return version

    def publish_playbook(self, note: str, actor: str, role: str) -> dict:
        with db() as s:
            draft = s.get(m.Setting, self._DRAFT_KEY)
            if draft is None:
                raise PlaybookRefused(["There is no draft to publish. Save a draft first."])
            version = self._publish(s, draft.value, note, actor, role, "playbook:publish")
            s.delete(draft)
        self._cache.pop("playbook", None)
        return {"ok": True, "version": version}

    def rollback_playbook(self, version: int, note: str, actor: str, role: str) -> dict:
        with db() as s:
            old = s.get(m.PlaybookVersion, version)
            if old is None:
                raise PlaybookRefused([f"There is no version {version}."])
            new = self._publish(s, old.text, note or f"Back to version {version}", actor, role,
                                "playbook:rollback", from_version=version)
        self._cache.pop("playbook", None)
        return {"ok": True, "version": new}

    # --------------------------------------------------------------- sessions
    def create_session(self, channel: str, caller_number: str = "") -> dict:
        mode = self.setting("ai_mode")
        sid = uuid.uuid4().hex
        digits = "".join(c for c in caller_number if c.isdigit())
        refused, start = "", {}
        if mode == AIMode.DISABLED.value:
            refused = "ai_disabled"
        else:
            # The hub is the menu: ask it whether the shop is taking orders. No answer = store offline.
            start = self.hub.session_start() if self.hub else {"reason": "hub_not_configured"}
            refused = start.get("reason", "")
        with db() as s:
            s.add(m.CallSession(id=sid, channel=channel, caller_last4=digits[-4:], mode=mode,
                                outcome="refused" if refused else "active"))
        if refused:
            return {"session_id": sid, "mode": AIMode.DISABLED.value, "action": "transfer", "reason": refused}
        with db() as s:
            draft = OrderDraft(session_id=sid)
            if len(digits) >= 10:
                draft.customer.phone = digits[-10:]  # caller ID is a hint; still must be read back
            s.add(m.Order(id=draft.id, session_id=sid, status=draft.status.value, draft=draft.model_dump(mode="json")))
        # The system prompt is the same text for every call, so the model's prompt cache is shared
        # across calls. What is true of this call only travels beside it (the worker gives it to the
        # model as call context, after the cached part).
        prompt = start["system_prompt"]
        call_context = ""
        if len(digits) >= 10:
            d = digits[-10:]
            call_context = (f"Caller ID shows {d[:3]}-{d[3:6]}-{d[6:]}. If they say this number is fine, read "
                            f"it back exactly as \"{spoken_phone(d)}\" (in Spanish: "
                            f"\"{spoken_phone(d, spanish=True)}\"), and after a yes call set_customer with "
                            "confirm_phone.")
        greeting = self.setting("hub_greeting")
        if start.get("store_closed"):
            # Never open with "ready to take your order" when the shop is not taking orders.
            greeting = ("Thank you for choosing Cassidy's Pizza, this is an automated assistant. "
                        + start["store_message"])
        return {"session_id": sid, "mode": mode, "greeting": greeting,
                "greeting_owner_approved": self.settings.greeting_owner_approved,
                "system_prompt": prompt, "call_context": call_context, "tools": start["tools"],
                **({"store_closed": True, "store_message": start["store_message"]} if start.get("store_closed") else {})}

    def add_session_event(self, sid: str, type_: str, data: dict) -> None:
        with db() as s:
            if s.get(m.CallSession, sid) is None:
                raise ToolError("not_found", "no such session")
            s.add(m.SessionEvent(session_id=sid, type=type_[:48], data=data))
            if type_ == "transfer_succeeded":
                s.get(m.CallSession, sid).outcome = "transferred"

    def end_session(self, sid: str) -> dict:
        with self._session_lock(sid), db() as s:
            # The order row is locked first, as in run_tool: a hang-up waits for a tool call still running
            # on another server instance (a submit can take seconds), and the two can never deadlock.
            order = s.scalar(select(m.Order).where(m.Order.session_id == sid).with_for_update())
            cs = s.get(m.CallSession, sid, populate_existing=True)
            if cs is None:
                raise ToolError("not_found", "no such session")
            if cs.ended_at is None:
                cs.ended_at = datetime.now(STORE_TZ)
            result = {"session_id": sid, "order_status": order.status if order else None}
            if order and order.status == S.DRAFT.value:
                draft = OrderDraft.model_validate(order.draft)
                if draft.hub_items:
                    # Never silently submit. Staff decide whether to call back. Saved through _save so
                    # the order row and its stored draft agree (a later tool call sees it is not a draft).
                    draft.status = S.DRAFT
                    self._save(s, order, draft, "system", "system", "call_ended_incomplete",
                               {"recoverable": bool(draft.customer.phone)}, to=S.ABANDONED)
                    cs.outcome = "abandoned"
                    result["order_status"] = S.ABANDONED.value
                elif cs.outcome == "active":
                    cs.outcome = "no_order"
            return result

    # ------------------------------------------------------------------ tools
    def _rate_ok(self, s, sid: str) -> bool:
        """Tool calls in the last minute for this call, counted in the database so the limit holds across
        every server instance."""
        since = datetime.now(timezone.utc) - timedelta(seconds=60)
        n = s.scalar(select(func.count()).select_from(m.SessionEvent)
                     .where(m.SessionEvent.session_id == sid, m.SessionEvent.at >= since,
                            m.SessionEvent.type == RATE_EVENT))
        return n < self.settings.tool_rate_limit_per_minute

    def run_tool(self, sid: str, name: str, args: dict, caller_turn: int | None = None) -> dict:
        """caller_turn: how many times the caller has spoken so far, as counted by the voice worker (not
        by the model). None from callers that do not count turns (scripted test calls)."""
        started = time.perf_counter()
        if self.hub is None:
            return _err("hub_not_configured", "the shop's system is not set up", action="transfer")
        if name not in HUB_TOOLS:
            return _err("unknown_tool", f"no tool named {name}")
        try:
            parsed = HUB_TOOLS[name].model_validate(args or {})
        except ValidationError as exc:
            return _err("invalid_arguments", "; ".join(f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in exc.errors()[:5]))
        with self._session_lock(sid):
            # Counted in its own short transaction, before anything else: a tool call that fails (and so
            # rolls its work back) still counts toward the limit.
            with db() as s:
                cs = s.get(m.CallSession, sid)
                if cs is None or cs.ended_at is not None:
                    return _err("no_session", "session not found or ended")
                if not self._rate_ok(s, sid):
                    return _err("rate_limited", "too many requests; offer a team member", action="transfer")
                s.add(m.SessionEvent(session_id=sid, type=RATE_EVENT, data={"tool": name}))
            self.hub.create_sent = None
            try:
                with db() as s:
                    mode = s.get(m.Setting, "ai_mode")
                    if mode is not None and mode.value == AIMode.DISABLED.value:
                        return _err("ai_disabled", "AI answering was switched off; transfer now", action="transfer")
                    # Row lock: tool calls for one call never interleave, even across server instances.
                    order = s.scalar(select(m.Order).where(m.Order.session_id == sid).with_for_update())
                    # Read under the lock: the call may have been ended by another instance meanwhile
                    # (the caller hung up), and an ended call takes no more tool calls.
                    cs = s.get(m.CallSession, sid, populate_existing=True)
                    if cs is None or cs.ended_at is not None:
                        return _err("no_session", "session not found or ended")
                    draft = OrderDraft.model_validate(order.draft)
                    draft.status = S(order.status)  # the row decides, should an older record disagree
                    draft.confirmations.caller_turn = caller_turn
                    # The menu, item, price and submit tools are answered from the hub (app/hub/runtime.py).
                    handler = getattr(self.hub, f"t_{name}", None) or getattr(self, f"_t_{name}")
                    result = handler(s, order, draft, parsed, cs)
                    cs.tool_calls += 1
                    cs.tool_latency_ms_total += int((time.perf_counter() - started) * 1000)
                    s.add(m.SessionEvent(session_id=sid, type=f"tool:{name}",
                                         data={"ok": result.get("ok", True), "error": result.get("error", "")}))
                    return {"ok": True, **result} if "ok" not in result else result
            except Exception as exc:
                sent = self.hub.create_sent
                if sent is not None:
                    # The shop was sent this order, then recording it here failed and was rolled back
                    # (whatever the error, a tool error included). The record must not be lost: note it
                    # in a fresh transaction and get a person.
                    logger.error("recording a sent order failed: %s", type(exc).__name__, exc_info=True)
                    return self._record_sent_order(sid, sent)
                if isinstance(exc, ToolError):
                    return _err(exc.code, exc.message, **exc.extra)
                tool_error = self.hub.tool_error(exc)
                if tool_error is None:
                    raise
                return _err(tool_error.code, tool_error.message, **tool_error.extra)
            finally:
                self.hub.create_sent = None

    def _record_sent_order(self, sid: str, sent: dict) -> dict:
        """The hub may hold this call's order but the transaction that recorded it was lost."""
        from app.hub.runtime import UNSURE_SAY, UNSURE_SAY_ES
        with db() as s:
            order = s.scalar(select(m.Order).where(m.Order.session_id == sid).with_for_update())
            cs = s.get(m.CallSession, sid, populate_existing=True)
            draft = OrderDraft.model_validate(order.draft)
            draft.status = S(order.status)
            consent = sent.pop("consent", "")
            if draft.status in (S.DRAFT, S.CUSTOMER_CONFIRMED):
                return self.hub._needs_staff(s, order, draft, cs, consent, "hub_order_unrecorded", **sent)
            draft.hub.update(sent)
            if draft.status == S.ABANDONED:  # the caller hung up meanwhile: still "the shop may have it"
                self._save(s, order, draft, "system", "system", "hub_order_unrecorded", dict(sent),
                           to=S.POS_UNCERTAIN)
                cs.outcome = "needs_staff"
            else:
                self._save(s, order, draft, "system", "system", "hub_order_unrecorded", dict(sent))
            return {"ok": False, "error": "order_needs_staff", "action": "transfer", "say": UNSURE_SAY,
                    "say_es": UNSURE_SAY_ES, "message": "the shop may already have this order; transfer now"}

    def _save(self, s, order: m.Order, draft: OrderDraft, actor: str, role: str, action: str, data: dict | None = None,
              to: S | None = None) -> None:
        frm = S(order.status)
        if to is not None and to != frm:
            check_transition(frm, to, role)
            draft.status = to
            order.status = to.value
        order.draft = draft.model_dump(mode="json")
        s.add(m.OrderEvent(order_id=order.id, actor=actor, role=role, action=action, from_status=frm.value,
                           to_status=order.status, data=data or {}))

    def _require_editable(self, draft: OrderDraft) -> None:
        if draft.status not in EDITABLE_BY_AGENT:
            raise ToolError("order_locked", f"order is {draft.status.value}; changes go through the team",
                            say=self._status_say(draft))

    @staticmethod
    def _status_say(draft: OrderDraft) -> str:
        """What the caller may be told about the order. An order the hub may or may not hold is never
        called "sent"."""
        if draft.hub and draft.status == S.POS_UNCERTAIN:
            from app.hub.runtime import UNSURE_SAY
            return UNSURE_SAY
        return customer_message(draft.status)

    @staticmethod
    def _summary(draft: OrderDraft) -> dict:
        # An empty order is an empty list, never a lookup.
        return {"items": draft.hub.get("lines", []) if draft.hub_items else [],
                "free": draft.hub.get("free", []) if draft.hub_items else []}

    def _t_set_customer(self, s, order, draft, a, cs) -> dict:
        self._require_editable(draft)
        c, conf = draft.customer, draft.confirmations
        data = a.model_dump(exclude={"confirm_phone", "confirm_address"}, exclude_none=True)
        if has_digit(data.get("first_name", "")):  # the first name prints on the kitchen ticket
            raise ToolError("invalid_name", NAME_HAS_DIGIT)
        if "phone" in data:
            digits = "".join(ch for ch in data["phone"] if ch.isdigit())
            if len(digits) == 11 and digits.startswith("1"):
                digits = digits[1:]
            if len(digits) != 10:
                raise ToolError("phone_invalid", "need a 10-digit phone number")
            data["phone"] = digits
            if digits != c.phone:
                conf.phone_confirmed = False
        if any(k in data and data[k] != getattr(c, k) for k in ("address1", "address2", "city", "state", "zip")):
            conf.address_confirmed = False
        for k, v in data.items():
            setattr(c, k, v.strip() if isinstance(v, str) else v)
        if a.confirm_phone is not None:
            confirmed = "".join(ch for ch in a.confirm_phone if ch.isdigit())[-10:]
            if confirmed != c.phone:
                raise ToolError("phone_mismatch", "the confirmed digits don't match; read the number back again")
            conf.phone_confirmed = True
        if a.confirm_address:
            if not (c.address1 and c.city and c.zip):
                raise ToolError("address_incomplete", "need street, city and zip before confirming")
            conf.address_confirmed = True
        conf.replay_token = ""
        self._save(s, order, draft, "agent", "agent", "set_customer", {"fields": sorted(data)})
        out = {"phone_last4": c.phone[-4:] if c.phone else "", "phone_confirmed": conf.phone_confirmed,
               "address_confirmed": conf.address_confirmed}
        if c.phone and not conf.phone_confirmed:
            out["read_back"] = spoken_phone(c.phone)  # say exactly this, then confirm_phone after a yes
            out["read_back_es"] = spoken_phone(c.phone, spanish=True)  # the same, for a Spanish caller
        return out

    def _t_request_human(self, s, order, draft, a, cs) -> dict:
        s.add(m.SessionEvent(session_id=cs.id, type="transfer_requested", data={"reason": a.reason[:200]}))
        if draft.status == S.DRAFT and draft.hub_items:
            self._save(s, order, draft, "agent", "agent", "transfer", {"reason": a.reason[:200]}, to=S.TRANSFERRED)
        return {"action": "transfer", "say": REQUEST_HUMAN_SAY, "say_es": REQUEST_HUMAN_SAY_ES,
                "handoff_summary": self._summary(draft)}

    def _t_submit_to_pos(self, s, order, draft, a, cs) -> dict:
        return _err("pos_disabled", "direct POS submission is disabled; use submit_for_review", pos_mode="hub")

    def _t_get_order_status(self, s, order, draft, a, cs) -> dict:
        return {"status": draft.status.value, "say": self._status_say(draft)}

    def _next_pos_order_id(self, s, order_id: str) -> str:
        """'C' + 9-digit sequence from the database, unique across processes."""
        row = m.PosOrderSequence(order_id=order_id)
        s.add(row)
        s.flush()
        return f"C{row.id:09d}"

    # ------------------------------------------------------------------ staff
    def list_orders(self, statuses: list[str] | None = None, limit: int = 100) -> list[dict]:
        """Every open order, plus the most recent `limit` finished ones, newest first."""
        done = [t.value for t in TERMINAL]
        with db() as s:
            base = select(m.Order).order_by(m.Order.created_at.desc())
            if statuses:
                rows = list(s.scalars(base.where(m.Order.status.in_(statuses)).limit(max(limit, 500))))
            else:
                rows = list(s.scalars(base.where(m.Order.status.not_in(done + [S.DRAFT.value]))))
                rows += list(s.scalars(base.where(m.Order.status.in_(done)).limit(limit)))
                rows.sort(key=lambda o: o.created_at, reverse=True)
            # One query for every order's call for the whole list, instead of a round trip per order on
            # every dashboard poll.
            ids = {o.session_id for o in rows}
            sessions = {c.id: c for c in s.scalars(select(m.CallSession).where(m.CallSession.id.in_(ids)))} if ids else {}
            return [self.order_view(o, s, sessions) for o in rows]

    @staticmethod
    def order_view(o: m.Order, s, sessions: dict | None = None) -> dict:
        """An order as staff see it. Staff check and send it on the POS, so nothing here asks for manual
        entry; lines and the total are the hub's own words."""
        draft = OrderDraft.model_validate(o.draft)
        cs = sessions.get(o.session_id) if sessions is not None else s.get(m.CallSession, o.session_id)
        hub = draft.hub

        def dollars(cents):
            return None if cents is None else f"{cents // 100}.{cents % 100:02d}"
        return {
            "id": o.id, "status": o.status, "version": o.version, "pos_order_id": o.pos_order_id,
            "created_at": o.created_at.isoformat(), "updated_at": o.updated_at.isoformat(),
            # Shadow mode or a simulated/test caller: never a real order to make.
            "shadow": (cs.mode == AIMode.SHADOW.value or cs.channel == "simulator") if cs else False,
            "manual_entry_required": False,
            "draft": draft.model_dump(mode="json"),
            "lines": [{"line_id": x.get("line_id", ""), "description": x.get("description", ""), "size": "",
                       "specialty": "", "toppings": [], "remove_standard": []} for x in hub.get("lines", [])],
            "findings": [],
            "quote": {"status": "hub", "subtotal": dollars(hub.get("subtotal_cents")), "discounts": "0",
                      "delivery": "0", "tax": dollars(hub.get("tax_cents")), "gratuity": "0",
                      "total": dollars(hub.get("total_cents")), "missing": [], "unverified": [], "lines": []},
            "free_ranch": 0,
            "hub": {"order_id": hub.get("order_id", ""), "status": hub.get("status", ""),
                    "revision": hub.get("revision"), "free": hub.get("free", [])},
        }

    def get_order(self, order_id: str) -> dict:
        with db() as s:
            o = s.get(m.Order, order_id)
            if o is None:
                raise ToolError("not_found", "no such order")
            view = self.order_view(o, s)
            view["events"] = [{"actor": e.actor, "role": e.role, "action": e.action, "from": e.from_status,
                               "to": e.to_status, "data": e.data, "at": e.at.isoformat()}
                              for e in s.scalars(select(m.OrderEvent).where(m.OrderEvent.order_id == o.id).order_by(m.OrderEvent.id))]
            return view

    def staff_action(self, order_id: str, action: str, actor: str, version: int, note: str = "") -> dict:
        """Close an order on this screen: handled on the POS (entered_in_pos) or rejected. Neither sends
        anything to the POS."""
        targets = {"reject": S.REJECTED, "entered_in_pos": S.ENTERED_IN_POS}
        if action not in targets:
            raise ToolError("bad_action", f"unknown action {action}")
        with db() as s:
            o = s.get(m.Order, order_id)
            if o is None:
                raise ToolError("not_found", "no such order")
            if o.version != version:
                raise ToolError("stale", "someone else changed this order; reload it")
            draft = OrderDraft.model_validate(o.draft)
            if action == "reject" and not note.strip():
                raise ToolError("reason_required", "say why the order is rejected")
            if note:
                draft.staff_notes = (draft.staff_notes + "\n" if draft.staff_notes else "") + f"{actor}: {note}"
            try:
                self._save(s, o, draft, actor, "staff", action, {"note": note}, to=targets[action])
            except TransitionError as exc:
                raise ToolError("bad_transition", str(exc)) from exc
            s.flush()
            return self.order_view(o, s)

    # ---------------------------------------------------------------- retention
    @staticmethod
    def _without_caller(draft: dict) -> dict:
        """A stored draft without what identifies the caller: name, phone, address, the words of consent
        and every note (the order's, each line's, and the copy of a line's note in the hub's line
        description). The order's contents, totals, hub order id and staff notes stay."""
        d = copy.deepcopy(draft)
        blank = Customer().model_dump()
        if d.get("customer") != blank:
            d["customer"] = blank
        conf = d.get("confirmations")
        if isinstance(conf, dict) and conf.get("consent_utterance"):
            conf["consent_utterance"] = ""
        if d.get("order_instructions"):
            d["order_instructions"] = ""
        for key in ("hub_items", "items"):  # "items": line items saved by an earlier build
            for line in d.get(key) or []:
                if isinstance(line, dict) and line.get("instructions"):
                    line["instructions"] = ""
        hub = d.get("hub")
        for line in (hub.get("lines") or []) if isinstance(hub, dict) else []:
            if isinstance(line, dict) and isinstance(line.get("description"), str):
                line["description"] = _LINE_NOTE.sub("", line["description"])
        return d

    def purge_personal_data(self, days: int) -> dict:
        """Erase what identifies a caller once an order has not changed for `days`, whatever its status:
        on the order, the customer fields, notes and words of consent (_without_caller); in its audit
        rows, the caller's words (the rows stay); on the call, its events, caller digits and transcript.
        Idempotent: an order is counted only when something was still there to erase."""
        cutoff = datetime.now(timezone.utc) - timedelta(days=max(days, 1))
        redacted: set[str] = set()
        with db() as s:
            # Audit rows first, picked by the same cutoff before the orders below are rewritten. Only rows
            # that still hold words are read, so the work stays small as history grows.
            old = select(m.Order.id).where(m.Order.updated_at < cutoff)
            said = or_(*(m.OrderEvent.data[k].as_string() != "" for k in _CALLER_WORDS))
            for e in s.scalars(select(m.OrderEvent).where(m.OrderEvent.order_id.in_(old), said)).all():
                erased = {**e.data, **{k: "" for k in _CALLER_WORDS if e.data.get(k)}}
                if erased != e.data:
                    e.data = erased
                    redacted.add(e.order_id)
            for o in s.scalars(select(m.Order).where(m.Order.updated_at < cutoff)).all():
                d = self._without_caller(o.draft)
                if d != o.draft:
                    o.draft = d
                    redacted.add(o.id)
            events = s.execute(m.SessionEvent.__table__.delete().where(m.SessionEvent.at < cutoff)).rowcount
            s.execute(m.CallSession.__table__.update().where(m.CallSession.started_at < cutoff)
                      .values(caller_last4="", transcript=None))
            s.add(m.AuditLog(actor="retention", role="system", action="purge_personal_data",
                             data={"days": days, "orders_redacted": len(redacted), "events_deleted": events}))
        return {"ok": True, "orders_redacted": len(redacted), "events_deleted": events}

    # ---------------------------------------------------------------- metrics
    def metrics(self) -> dict:
        """Live-tab numbers, computed in the database (counts and sums) so the cost stays flat as history grows."""
        C, O = m.CallSession, m.Order
        recent = datetime.now(timezone.utc) - timedelta(hours=3)
        with db() as s:
            by_outcome = dict(s.execute(select(C.outcome, func.count()).group_by(C.outcome)).all())
            by_status = dict(s.execute(select(O.status, func.count()).group_by(O.status)).all())
            total_calls, tool_calls, latency = s.execute(
                select(func.count(), func.coalesce(func.sum(C.tool_calls), 0),
                       func.coalesce(func.sum(C.tool_latency_ms_total), 0))).one()
            active = list(s.scalars(select(C).where(C.ended_at.is_(None), C.outcome == "active",
                                                    C.started_at >= recent).order_by(C.started_at.desc()).limit(50)))
            staff_edits = s.scalar(select(func.count()).select_from(m.OrderEvent).where(m.OrderEvent.action == "edit"))
            transfer_failed = s.scalar(select(func.count()).select_from(m.SessionEvent)
                                       .where(m.SessionEvent.type == "transfer_failed"))
            last = s.execute(select(C.started_at, C.ended_at).where(C.ended_at.is_not(None))
                             .order_by(C.started_at.desc()).limit(200)).all()
        durations = sorted((e - b).total_seconds() for b, e in last if b and e and (b.tzinfo is None) == (e.tzinfo is None))
        finished = (total_calls - by_outcome.get("active", 0)) or 1
        return {
            "active_calls": [{"session_id": c.id, "caller_last4": c.caller_last4, "mode": c.mode,
                              "started_at": c.started_at.isoformat()} for c in active],
            "sessions_total": total_calls, "outcomes": by_outcome, "orders_by_status": by_status,
            "transfer_rate": round(by_outcome.get("transferred", 0) / finished, 3),
            "abandon_rate": round(by_outcome.get("abandoned", 0) / finished, 3),
            "transfer_failures": transfer_failed, "staff_edits": staff_edits,
            "avg_tool_latency_ms": round(latency / (tool_calls or 1), 1),
            "median_call_seconds": durations[len(durations) // 2] if durations else None,
            "cost_per_call": None, "cost_note": "provider usage is not wired yet; see docs/research/PROVIDERS.md formula",
            "pending_review": by_status.get(S.PENDING_REVIEW.value, 0),
        }
