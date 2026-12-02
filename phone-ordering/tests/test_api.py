"""API, auth, staff workflow, kill switch and concurrency, against the fake hub. All customer data is synthetic."""
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from app.db import models as m
from app.db.session import db
from app.orders.models import OrderStatus as S
from app.orders.state import TransitionError, check_transition, customer_message
from app.service import Runtime
from tests.conftest import ADMIN, AGENT, HUB_KEY, STAFF, STAFF2, H, make_settings

PEPPERONI = {"item_id": "pizza_cheese", "size_id": "large", "options": [{"option_id": "pepperoni"}]}


def place_order(client, fake, phone="8315550111"):
    """A simulated call (never sent to the hub) that ends pending review. Returns the session id."""
    sid = client.post("/api/sessions", json={"channel": "simulator", "caller_number": phone}, headers=H(AGENT)).json()["session_id"]
    t = lambda name, body=None: client.post(f"/api/sessions/{sid}/tools/{name}", json=body or {}, headers=H(AGENT)).json()  # noqa: E731
    fake.push_fixture("quote_ok_simple")
    assert t("add_item", PEPPERONI)["ok"]
    t("set_customer", {"first_name": "Lee", "confirm_phone": phone})
    t("set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP"})
    fake.push_fixture("quote_ok_simple")
    v = t("validate_order")
    assert v["ready"], v
    fake.push_fixture("quote_ok_simple")
    fake.push_fixture("status_open")
    r = t("submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes please"})
    assert r["status"] == "pending_review", r
    client.post(f"/api/sessions/{sid}/end", headers=H(AGENT))
    return sid


def test_auth_boundaries(client):
    assert client.get("/api/staff/orders").status_code == 401
    assert client.get("/api/staff/orders", headers=H(AGENT)).status_code == 403  # agent is not staff
    assert client.post("/api/sessions", json={}, headers=H(STAFF)).status_code == 403  # staff is not the agent
    assert client.get("/api/admin/audit", headers=H(STAFF)).status_code == 403
    assert client.get("/api/admin/audit", headers=H(ADMIN)).status_code == 200


def test_session_payload_and_secret_hygiene(client):
    s = client.post("/api/sessions", json={"channel": "phone", "caller_number": "+18315550123"}, headers=H(AGENT)).json()
    assert s["mode"] == "test_only" and len(s["tools"]) == 12 and s["greeting"].startswith("Thank you for choosing Cassidy")
    body = str(s) + str(client.get("/api/health").json()) + str(client.get("/api/staff/health", headers=H(STAFF)).json())
    body += str(client.get("/api/admin/settings", headers=H(ADMIN)).json())
    assert HUB_KEY not in body


def test_staff_close_and_audit(client, fake):
    place_order(client, fake)
    orders = client.get("/api/staff/orders?status=pending_review", headers=H(STAFF)).json()
    assert len(orders) == 1 and orders[0]["manual_entry_required"] is False and orders[0]["hub"]["status"] == "NOT_SENT_TEST_CALL"
    o = orders[0]
    r = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": "reject", "version": o["version"]}, headers=H(STAFF))
    assert r.status_code == 400 and r.json()["error"] == "reason_required"
    for gone in ("accept", "edit", "recover", "send_to_pos", "confirm_in_pos"):
        r = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": gone, "version": o["version"]}, headers=H(STAFF))
        assert r.json()["error"] == "bad_action", gone
    done = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": "entered_in_pos", "version": o["version"],
                                                                    "note": "found it on the POS"}, headers=H(STAFF2)).json()
    assert done["status"] == "entered_in_pos"
    stale = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": "reject", "version": o["version"], "note": "x"},
                        headers=H(STAFF))
    assert stale.json()["error"] == "stale"
    events = client.get(f"/api/staff/orders/{o['id']}", headers=H(STAFF)).json()["events"]
    assert events[-1]["action"] == "entered_in_pos" and events[-1]["actor"] == "joe"


def test_agent_cannot_discount(client, fake):
    sid = place_order(client, fake)
    r = client.post(f"/api/sessions/{sid}/tools/apply_discount", json={"pct": 50}, headers=H(AGENT)).json()
    assert r["error"] == "unknown_tool"


def test_kill_switch_any_staff_but_reenable_needs_admin(client):
    assert client.post("/api/staff/kill-switch", headers=H(STAFF)).json()["ai_mode"] == "disabled"
    s = client.post("/api/sessions", json={"channel": "phone"}, headers=H(AGENT)).json()
    assert s["mode"] == "disabled" and s["action"] == "transfer"
    assert client.put("/api/admin/settings", json={"key": "ai_mode", "value": "test_only"}, headers=H(STAFF)).status_code == 403
    assert client.put("/api/admin/settings", json={"key": "ai_mode", "value": "test_only"}, headers=H(ADMIN)).json()["ok"]
    # There is no POS mode to switch any more.
    assert client.put("/api/admin/settings", json={"key": "pos_mode", "value": "hub"}, headers=H(ADMIN)).status_code == 422


def test_abandoned_call_is_never_submitted(client, fake):
    sid = client.post("/api/sessions", json={"channel": "simulator", "caller_number": "8315550199"}, headers=H(AGENT)).json()["session_id"]
    fake.push_fixture("quote_ok_simple")
    client.post(f"/api/sessions/{sid}/tools/add_item", json=PEPPERONI, headers=H(AGENT))
    assert client.post(f"/api/sessions/{sid}/end", headers=H(AGENT)).json()["order_status"] == "abandoned"
    assert client.post(f"/api/sessions/{sid}/tools/get_order_status", json={}, headers=H(AGENT)).json()["error"] == "no_session"


def test_orders_get_unique_references(client, fake):
    phones = [f"83155502{n:02d}" for n in range(4)]
    for p in phones:
        place_order(client, fake, p)
    orders = client.get("/api/staff/orders", headers=H(STAFF)).json()
    assert len(orders) == 4
    assert len({o["pos_order_id"] for o in orders}) == 4
    assert {o["draft"]["customer"]["phone"] for o in orders} == set(phones)


def test_concurrent_callers_and_serialized_tool_calls(client):
    with ThreadPoolExecutor(max_workers=6) as pool:
        sids = list(pool.map(lambda _: client.post("/api/sessions", json={"channel": "simulator"}, headers=H(AGENT)).json()["session_id"],
                             range(6)))
    assert len(set(sids)) == 6
    sid = sids[0]
    with ThreadPoolExecutor(max_workers=6) as pool:
        res = list(pool.map(lambda n: client.post(f"/api/sessions/{sid}/tools/set_customer", json={"first_name": f"Lee{'abcdef'[n]}"},
                                                  headers=H(AGENT)).json(), range(6)))
    assert all(r["ok"] for r in res)
    with db() as s:
        assert s.get(m.CallSession, sid).tool_calls == 6


def test_simulated_callers_orders_are_shadow(client, fake):
    place_order(client, fake)  # place_order uses channel "simulator"
    assert client.get("/api/staff/orders", headers=H(STAFF)).json()[0]["shadow"] is True


def test_without_hub_settings_the_service_starts_and_refuses_calls(tmp_path):
    s = make_settings(tmp_path)
    rt = Runtime(s)
    rt.create_schema()
    rt.bootstrap()
    c = TestClient(create_app(s, rt))
    assert c.get("/api/health").json() == {"ok": False}
    assert c.get("/api/staff/health", headers=H(STAFF)).json()["hub_configured"] is False
    sess = c.post("/api/sessions", json={"channel": "phone"}, headers=H(AGENT)).json()
    assert sess["action"] == "transfer" and sess["reason"] == "hub_not_configured"


def test_orders_saved_by_an_earlier_build_still_load_and_close(client, runtime):
    """A database used before hub-only: a pos_mode row and an order with its own line items."""
    with db() as s:
        s.merge(m.Setting(key="pos_mode", value="manual"))  # whatever an earlier build stored
        s.add(m.CallSession(id="legacy", channel="phone", caller_last4="0100", mode="test_only", outcome="submitted"))
        s.add(m.Order(id="legacyorder", session_id="legacy", status="accepted",
                      draft={"id": "legacyorder", "session_id": "legacy", "status": "accepted",
                             "items": [{"line_id": "a1", "group_id": "M1", "size_id": "G3"}], "staff_discounts": [],
                             "customer": {"first_name": "Old", "phone": "8315550100"}}))
    runtime.bootstrap()
    sess = client.post("/api/sessions", json={"channel": "phone"}, headers=H(AGENT)).json()
    assert "action" not in sess and "pizza_cheese" in sess["system_prompt"]  # still the hub
    [o] = client.get("/api/staff/orders?status=accepted", headers=H(STAFF)).json()
    assert o["hub"]["status"] == "" and o["lines"] == []
    done = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": "entered_in_pos", "version": o["version"]},
                       headers=H(STAFF)).json()
    assert done["status"] == "entered_in_pos"
    assert done["draft"]["items"] == [{"line_id": "a1", "group_id": "M1", "size_id": "G3"}]  # kept as it was


def test_state_machine_roles():
    check_transition(S.PENDING_REVIEW, S.ENTERED_IN_POS, "staff")
    with pytest.raises(TransitionError):
        check_transition(S.PENDING_REVIEW, S.ENTERED_IN_POS, "agent")
    with pytest.raises(TransitionError):
        check_transition(S.POS_SENT, S.POS_UNCERTAIN, "staff")  # only the system records an unanswered create
    with pytest.raises(TransitionError):
        check_transition(S.DRAFT, S.PENDING_REVIEW, "agent")  # must pass customer confirmation
    for st in S:
        # Nothing the caller can hear says "confirmed" as a fact: only staff sending the order to the
        # kitchen confirms it, and that happens after the call. "for confirmation" / "confirming it"
        # / "until they confirm it" describe what the team will do.
        said = customer_message(st).lower()
        assert "confirmed" not in said, (st, said)
