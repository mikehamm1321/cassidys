"""The retention job (/api/cron/retention, DATA_RETENTION_DAYS) erases what it promises (review 2026-11-23).

Every order last changed before the window loses what identifies the caller, whatever its status:
name, phone, address, notes, the words of consent, and the consent and transfer words in its
audit rows (the rows stay). Staff notes stay. Newer orders are untouched; a second run changes nothing.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.main import create_app
from app.db import models as m
from app.db.session import db
from app.hub.models import HubLine
from app.orders.models import Customer, OrderDraft
from app.orders.models import OrderStatus as S
from tests.conftest import HUB_KEY, H, hub_runtime, make_settings
from tests.test_hub_mode import PEPPERONI, at_submit, make_rt, start, submit

PHONE = "8315550177"
# Everything below identifies the caller or repeats their words.
SECRETS = [PHONE, "831 555 0177", "Dana", "Smith", "dana@example.com", "12 Main St", "95076", "peanut",
           "well done", "that's right"]
STATUSES = [s.value for s in S]
OLD = datetime.now(timezone.utc) - timedelta(days=400)


def seed(status: str, *, old: bool, details: bool = True) -> str:
    """An order as the call flow leaves it, with its call and audit rows. Returns the order id."""
    sid = uuid.uuid4().hex
    draft = OrderDraft(session_id=sid, status=S(status))
    if details:
        draft.customer = Customer(first_name="Dana", last_name="Smith", phone=PHONE, email="dana@example.com",
                                  address1="12 Main St", city="Watsonville", state="CA", zip="95076")
        draft.order_instructions = "peanut allergy"
        draft.confirmations.consent_utterance = "yes Dana, that's right"
        line = HubLine(item_id="pizza_cheese", size_id="large", instructions="well done")
        draft.hub_items = [line.model_dump(mode="json")]
        described = {"line_id": line.line_id, "description": "1x Large Cheese Pizza: Pepperoni [well done]"}
        draft.hub = {"lines": [described], "free": ["1 Ranch"], "total_cents": 2299, "order_id": "hub-1",
                     "external_id": f"call-{sid}"}
    draft.staff_notes = "maria: called back"
    with db() as s:
        s.add(m.CallSession(id=sid, channel="phone", caller_last4=PHONE[-4:], mode="test_only", outcome="submitted"))
        s.add(m.Order(id=draft.id, session_id=sid, status=status, draft=draft.model_dump(mode="json")))
        s.flush()
        if details:
            s.add(m.OrderEvent(order_id=draft.id, actor="agent", role="agent", action="customer_confirmed",
                               data={"consent": "yes Dana, that's right"}))
            s.add(m.OrderEvent(order_id=draft.id, actor="agent", role="agent", action="transfer",
                               data={"reason": "Dana Smith at 831 555 0177 wants a person"}))
        s.add(m.OrderEvent(order_id=draft.id, actor="agent", role="agent", action="set_customer",
                           data={"fields": ["first_name", "phone"]}))
    if old:
        age(draft.id)
    return draft.id


def age(order_id: str) -> None:
    with db() as s:
        s.execute(m.Order.__table__.update().where(m.Order.id == order_id).values(updated_at=OLD))
        sid = s.get(m.Order, order_id).session_id
        s.execute(m.CallSession.__table__.update().where(m.CallSession.id == sid).values(started_at=OLD))


def call_row(sid: str) -> dict:
    with db() as s:
        cs = s.get(m.CallSession, sid)
        return {c.name: getattr(cs, c.name) for c in m.CallSession.__table__.columns}


def snapshot(order_id: str) -> tuple:
    with db() as s:
        o = s.get(m.Order, order_id)
        events = [(e.action, e.data) for e in s.scalars(select(m.OrderEvent).where(m.OrderEvent.order_id == order_id)
                                                        .order_by(m.OrderEvent.id))]
        return o.draft, o.status, o.version, o.updated_at, events


@pytest.mark.parametrize("status", STATUSES)
def test_every_old_order_is_erased_whatever_its_status(runtime, status):
    old = seed(status, old=True)
    new = seed(status, old=False)
    untouched = snapshot(new)

    assert runtime.purge_personal_data(180) == {"ok": True, "orders_redacted": 1, "events_deleted": 0}

    order = runtime.get_order(old)
    d = order["draft"]
    assert order["status"] == status
    assert d["customer"] == Customer().model_dump()
    assert d["confirmations"]["consent_utterance"] == ""
    assert d["order_instructions"] == ""
    assert [x["instructions"] for x in d["hub_items"]] == [""]
    assert [x["description"] for x in d["hub"]["lines"]] == ["1x Large Cheese Pizza: Pepperoni"]
    assert d["hub"]["total_cents"] == 2299 and d["hub"]["free"] == ["1 Ranch"]  # contents and totals stay
    assert d["staff_notes"] == "maria: called back"  # staff's own words are not erased
    # The audit rows stay; only the caller's words in them go.
    assert [(e["action"], e["data"]) for e in order["events"]] == [
        ("customer_confirmed", {"consent": ""}), ("transfer", {"reason": ""}),
        ("set_customer", {"fields": ["first_name", "phone"]})]
    text = str(order)
    assert [x for x in SECRETS if x in text] == []
    assert PHONE not in str(call_row(d["session_id"]))  # caller_last4 may stay; never more

    assert snapshot(new) == untouched


def test_a_second_run_changes_nothing(runtime):
    ids = [seed("pending_review", old=True), seed("pos_uncertain", old=True), seed("draft", old=True)]
    nothing = seed("abandoned", old=True, details=False)  # nothing to erase: never counted
    new = seed("draft", old=False)
    assert runtime.purge_personal_data(180)["orders_redacted"] == 3
    assert runtime.purge_personal_data(180) == {"ok": True, "orders_redacted": 0, "events_deleted": 0}
    # Erased orders fall in the window again later: still nothing to do.
    for oid in ids:
        age(oid)
    before = {oid: snapshot(oid) for oid in [*ids, nothing]}
    assert runtime.purge_personal_data(180) == {"ok": True, "orders_redacted": 0, "events_deleted": 0}
    assert {oid: snapshot(oid) for oid in [*ids, nothing]} == before
    assert runtime.get_order(new)["draft"]["customer"]["phone"] == PHONE


def test_an_old_order_from_a_real_call_keeps_nothing_that_identifies_the_caller(tmp_path, fake):
    rt = make_rt(tmp_path, fake, hub_test_orders=True)
    sid = start(rt, "+18315550177")
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", {**PEPPERONI, "instructions": "well done"})["ok"]
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP",
                                                "order_instructions": "peanut allergy"})["ok"]
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "last_name": "Smith",
                                              "confirm_phone": PHONE})["ok"]
    fake.push_fixture("quote_ok_simple")
    v = rt.run_tool(sid, "validate_order", {}, caller_turn=1)
    assert v["ready"], v
    at_submit(fake, "create_201")
    assert submit(rt, sid, v, words="yes Dana, that's right")["status"] == "pending_review"
    rt.end_session(sid)
    [oid] = [o["id"] for o in rt.list_orders()]
    assert [x for x in SECRETS if x in str(rt.get_order(oid))]  # the details are there to start with

    age(oid)
    assert rt.purge_personal_data(180)["orders_redacted"] == 1

    order = rt.get_order(oid)
    assert order["status"] == "pending_review"  # the normal end of a call, open on the POS
    assert [x for x in SECRETS if x in str(order)] == []
    assert order["draft"]["hub"]["order_id"]  # staff can still find it on the POS
    row = call_row(sid)
    assert PHONE not in str(row) and row["transcript"] is None


def test_the_cron_answer_keeps_its_shape(tmp_path, fake):
    st = make_settings(tmp_path, cron_secret="cron-secret-0123456789", hub_base_url="http://hub.test",
                       hub_api_key=HUB_KEY)
    c = TestClient(create_app(st, hub_runtime(st, fake)))
    seed("pending_review", old=True)
    seed("pending_review", old=False)
    r = c.get("/api/cron/retention", headers=H("cron-secret-0123456789"))
    assert r.status_code == 200 and r.json() == {"ok": True, "orders_redacted": 1, "events_deleted": 0}
    assert c.get("/api/cron/retention", headers=H("cron-secret-0123456789")).json()["orders_redacted"] == 0
