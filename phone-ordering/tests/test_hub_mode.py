"""The call flow against the fake hub (recorded answers from a real hub).

The scenario plays the LLM: it makes the tool calls a correct agent would, and the tests check
what the backend does with the hub's answers. See docs/POS_INTEGRATION.md.
"""
from __future__ import annotations

import copy

import httpx
import pytest

from app.service import Runtime
from tests.conftest import make_settings
from tests.hub_fake import FakeHub

KEY = "cpk_test_key_for_the_fake_hub"
PEPPERONI = dict(item_id="pizza_cheese", size_id="large", options=[{"option_id": "pepperoni"}])


@pytest.fixture
def fake():
    return FakeHub()


def make_rt(tmp_path, fake, **over):
    st = make_settings(tmp_path, hub_base_url="http://hub.test", hub_api_key=KEY, **over)
    rt = Runtime(st, hub_transport=httpx.MockTransport(fake))
    rt.hub.client._sleep = lambda _s: None  # no real waiting between retries
    rt.create_schema()
    rt.bootstrap()
    return rt


@pytest.fixture
def rt(tmp_path, fake):
    return make_rt(tmp_path, fake, hub_test_orders=True)


def start(rt, number="+18315550100"):
    sess = rt.create_session("phone", number)
    assert "action" not in sess, sess
    return sess["session_id"]


def posts(fake, suffix):
    return [r for r in fake.requests if r.method == "POST" and r.path.endswith(suffix)]


def at_submit(fake, *then, quote="quote_ok_simple"):
    """Queue what submit_for_review asks the hub: the quote, a fresh status, then `then`."""
    if isinstance(quote, str):
        fake.push_fixture(quote)
    else:
        fake.push(200, quote)
    fake.push_fixture("status_open")
    for item in then:
        if isinstance(item, str):
            fake.push_fixture(item)
        elif isinstance(item, Exception):
            fake.push_exception(item)
        else:
            fake.push(*item)


def submit(rt, sid, v, words="yes please", turn=2):
    return rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": words},
                       caller_turn=turn)


def stored_status(rt, sid):
    return rt.run_tool(sid, "get_order_status", {})["status"]


def stored(rt):
    return rt.list_orders(statuses=None, limit=10)[0]


def ready_order(rt, fake, sid, turn=1):
    """One large pepperoni, carryout, name and confirmed phone. Returns the validate answer.
    turn: the worker's count of caller utterances at the read-back (None: a caller that counts none)."""
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", PEPPERONI)["ok"]
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP"})["ok"]
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "phone": "8315550100",
                                              "confirm_phone": "8315550100"})["ok"]
    fake.push_fixture("quote_ok_simple")
    v = rt.run_tool(sid, "validate_order", {}, caller_turn=turn)
    assert v["ready"], v
    return v


# ---------------------------------------------------------------- session start
def test_session_uses_the_hub_menu_and_tools(rt, fake):
    sess = rt.create_session("phone", "")
    assert sess["mode"] != "disabled"
    assert "pizza_combination" in sess["system_prompt"] and "G7" not in sess["system_prompt"]
    add = next(t for t in sess["tools"] if t["name"] == "add_item")
    assert "item_id" in add["input_schema"]["properties"]
    assert "store_closed" not in sess


def test_session_uses_the_hub_playbook_and_a_carryout_greeting(rt, fake):
    sess = rt.create_session("phone", "")
    assert "carryout" in sess["greeting"] and "dine in" not in sess["greeting"].lower()
    prompt = sess["system_prompt"]
    assert "section_items" in prompt and "section_specialties" not in prompt
    assert "DINE_IN" not in prompt and "free_ranch" not in prompt
    assert len(prompt) < 22_000  # read by the model on every turn: keep it lean


def test_store_offline_at_call_start_transfers(tmp_path, fake):
    rt = make_rt(tmp_path, fake)
    for _ in range(6):
        fake.push_exception(httpx.ConnectTimeout("no route"))
    sess = rt.create_session("phone", "")
    assert sess["action"] == "transfer" and sess["reason"] == "store_offline"


def test_closed_shop_is_told_to_the_caller(rt, fake):
    closed = {"now": "2026-11-16T07:00:00.000Z", "timeZone": "America/Los_Angeles", "status": "CLOSED",
              "acceptingOrders": False, "message": "We're closed right now. We open today at 11:00 AM."}
    fake.push(200, closed)
    sess = rt.create_session("phone", "")
    assert sess["store_closed"] is True
    assert "ready to take your" not in sess["greeting"] and "We open today at 11:00 AM." in sess["greeting"]
    assert "automated assistant" in sess["greeting"]
    assert "We open today at 11:00 AM." in sess["system_prompt"]
    assert "do not take an order" in sess["system_prompt"]


NOT_READY = {"now": "2026-11-24T02:33:15.064Z", "timeZone": "America/Los_Angeles", "status": "NOT_READY",
             "acceptingOrders": False, "retryAfterSeconds": 60,
             "message": "We can't take phone orders right now. Please call back in a few minutes."}


def test_shop_system_down_at_call_start_transfers_to_staff_not_call_back(rt, fake):
    # Owner, 2026-11-23: with the shop's system silent or paused (NOT_READY, as the relay answers 60 s
    # after the hub's last heartbeat) the shop may well be open: the caller goes to a person.
    fake.push(200, NOT_READY)
    sess = rt.create_session("phone", "")
    assert sess["action"] == "transfer" and sess["reason"] == "store_offline"
    assert "greeting" not in sess


def test_shop_system_going_down_mid_call_transfers_at_submit(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    fake.push_fixture("quote_ok_simple")
    fake.push(200, NOT_READY)
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and r["action"] == "transfer"
    assert "call back" not in r.get("say", "")
    assert not posts(fake, "/integrations/ai-orders")


def test_hub_mode_needs_hub_settings(tmp_path):
    st = make_settings(tmp_path)
    rt = Runtime(st)
    rt.create_schema()
    rt.bootstrap()
    sess = rt.create_session("phone", "")
    assert sess["action"] == "transfer" and sess["reason"] == "hub_not_configured"
    r = rt.run_tool(sess["session_id"], "add_item", PEPPERONI)
    assert r["error"] == "hub_not_configured" and r["action"] == "transfer"


# ---------------------------------------------------------------- building the order
def test_add_item_is_quoted_by_the_hub_and_carries_no_price(rt, fake):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    r = rt.run_tool(sid, "add_item", PEPPERONI)
    assert r["ok"] and r["items"][0]["description"] == "1x Large Cheese Pizza: Pepperoni"
    assert r["free"] == ["1 Ranch"]
    assert "total" not in r and "$" not in str(r)
    sent = posts(fake, "/ai-orders/quote")[-1].json
    assert sent["fulfillment"] == {"type": "PICKUP"}
    assert sent["cart"]["lines"][0]["itemId"] == "pizza_cheese"
    assert "price" not in str(sent).lower() and "discount" not in str(sent).lower()


def test_a_missing_choice_becomes_a_question_and_the_line_is_not_kept(rt, fake):
    sid = start(rt)
    fake.push_fixture("clarify_missing_flavor")
    r = rt.run_tool(sid, "add_item", {"item_id": "soda_2l", "size_id": "regular"})
    assert not r["ok"] and r["error"] == "invalid_item"
    p = r["problems"][0]
    assert "needs a flavor" in p["ask"] and "Root Beer" in p["choices"] and "root_beer" in p["choice_ids"]
    assert rt.run_tool(sid, "validate_order", {})["blocking"][0]["code"] == "empty_order"


def test_a_problem_on_another_line_is_a_warning_not_a_refusal(rt, fake):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    first = rt.run_tool(sid, "add_item", PEPPERONI)["line_id"]
    # The hub now objects to line 0 (say it was 86'd meanwhile), not to the new line 1.
    body = copy.deepcopy(fake.fixture("clarify_unknown_topping")["body"])
    fake.push(200, body)
    r = rt.run_tool(sid, "add_item", {"item_id": "breadsticks", "size_id": "regular"})
    assert r["ok"] and r["warnings"][0]["line_id"] == first


def test_old_pos_ids_are_refused(rt, fake):
    sid = start(rt)
    r = rt.run_tool(sid, "add_item", {"size_id": "G11", "specialty_id": "S23"})
    assert r["error"] == "invalid_arguments" and not posts(fake, "/quote")


def test_dine_in_and_delivery_are_refused_without_asking_the_hub(rt, fake):
    sid = start(rt)
    before = len(fake.requests)
    for kind in ("DINE_IN", "DELIVERY"):
        r = rt.run_tool(sid, "set_fulfillment", {"order_type": kind})
        assert r["error"] == "order_type_not_available" and "carryout" in r["message"]
    assert len(fake.requests) == before


def test_too_large_for_the_agent_transfers(rt, fake):
    sid = start(rt)
    fake.push_fixture("error_too_large")
    r = rt.run_tool(sid, "add_item", {"item_id": "pizza_combination", "size_id": "xlarge", "quantity": 8})
    assert r["error"] == "large_order" and r["action"] == "transfer"


def test_local_limits_still_apply(rt, fake):
    sid = start(rt)
    r = rt.run_tool(sid, "add_item", {**PEPPERONI, "quantity": 11})
    assert r["error"] == "large_order" and r["action"] == "transfer"
    assert not posts(fake, "/quote")


def test_note_too_long_is_refused_never_cut(rt, fake):
    sid = start(rt)
    r = rt.run_tool(sid, "set_fulfillment", {"order_instructions": "x" * 490})
    assert r["error"] == "note_too_long"


def test_hub_offline_mid_call_transfers(rt, fake):
    sid = start(rt)
    for _ in range(2):
        fake.push_exception(httpx.ReadTimeout("slow"))
    r = rt.run_tool(sid, "add_item", PEPPERONI)
    assert r["error"] == "store_offline" and r["action"] == "transfer"


# ---------------------------------------------------------------- read-back and submit
def test_read_back_uses_only_the_hub_total(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    total = fake.fixture("quote_ok_simple")["body"]["totalCents"]
    spoken = f"${total // 100}.{total % 100:02d}"
    assert spoken in v["replay_text"] and v["replay_text"].count("$") == 1
    assert "estimated" in v["replay_text"]  # the hub menu is still a placeholder
    assert v["price"] == {"status": "estimate", "total": spoken, "say": v["price"]["say"]}
    assert "Dana" in v["replay_text"] and "0100" in v["replay_text"]


def test_submit_creates_the_order_on_the_hub_once(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    r = submit(rt, sid, v)
    assert r["ok"] and r["status"] == "pending_review"
    assert "sent to the team for confirmation" in r["say"] and "confirmed in" not in r["say"]
    [made] = posts(fake, "/integrations/ai-orders")
    assert made.json["externalOrderId"] == f"call-{sid}"
    assert made.headers["idempotency-key"] == made.json["externalOrderId"]
    assert made.json["caller"] == {"name": "Dana", "phone": "+18315550100"}
    assert set(made.json) == {"externalOrderId", "caller", "fulfillment", "cart"}
    order = stored(rt)
    assert order["hub"]["status"] == "WAITING_FOR_STAFF"
    assert order["hub"]["order_id"] == fake.fixture("create_201")["body"]["orderId"]
    assert order["manual_entry_required"] is False
    assert order["draft"]["hub_items"][0]["hub_line_id"] == "ai-1"
    # locked afterwards, as before
    assert rt.run_tool(sid, "add_item", PEPPERONI)["error"] == "order_locked"
    assert rt.run_tool(sid, "submit_to_pos", {})["error"] == "pos_disabled"


def test_no_submit_without_the_read_back_token_or_consent(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "submit_for_review", {"replay_token": "0" * 16, "consent_utterance": "yes"})[
        "error"] == "replay_mismatch"
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "  "})[
        "error"] in ("consent_missing", "invalid_arguments")
    assert not posts(fake, "/integrations/ai-orders")


def test_a_total_that_changed_since_the_read_back_voids_the_yes(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    dearer = copy.deepcopy(fake.fixture("quote_ok_simple")["body"])
    dearer["totalCents"] += 100
    fake.push(200, dearer)
    r = rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes"})
    assert r["error"] == "replay_mismatch" and not posts(fake, "/integrations/ai-orders")


def test_a_republished_menu_since_the_read_back_voids_the_yes(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    newer = copy.deepcopy(fake.fixture("quote_ok_simple")["body"])
    newer["menuVersionId"] = "01a1e215-0000-7000-8000-000000000000"
    fake.push(200, newer)
    r = rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes"})
    assert r["error"] == "replay_mismatch"


def test_any_change_after_the_read_back_needs_a_new_one(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    assert rt.run_tool(sid, "set_fulfillment", {"no_ranch": True})["ok"]
    fake.push_fixture("quote_ok_no_ranch")
    r = rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes"})
    assert r["error"] == "replay_mismatch"


def test_hub_offline_before_the_create_places_nothing(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    for _ in range(2):
        fake.push_exception(httpx.ConnectError("down"))  # the quote: nothing was sent yet
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and r["action"] == "transfer"
    assert not posts(fake, "/integrations/ai-orders")
    assert rt.run_tool(sid, "get_order_status", {})["status"] == "draft"
    assert rt.end_session(sid)["order_status"] == "abandoned"  # staff can see it and call back


@pytest.mark.parametrize("failure", ["timeout", "in_progress"])
def test_no_answer_to_the_create_is_unknown_not_nothing_placed(rt, fake, failure):
    """A create that got no answer may be on the hub. The caller is told neither "sent" nor
    "nothing was placed"; the order is locked and marked for a person to check on the POS."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    if failure == "timeout":
        lost = [httpx.ReadTimeout("slow")] * 2
    else:
        busy = {"error": {"code": "IDEMPOTENCY_IN_PROGRESS", "message": "still running", "retryable": True,
                          "requestId": "r1"}}
        lost = [(409, busy)] * 2
    at_submit(fake, *lost)
    r = submit(rt, sid, v)
    assert r["ok"] is False and r["error"] == "order_needs_staff" and r["action"] == "transfer"
    assert "nothing was placed" not in str(r) and "sent to the team" not in str(r)
    assert "wasn't able to confirm" in r["say"]
    keys = {p.headers["idempotency-key"] for p in posts(fake, "/integrations/ai-orders")}
    assert keys == {f"call-{sid}"} and len(posts(fake, "/integrations/ai-orders")) == 2  # same key every try
    order = stored(rt)
    assert order["status"] == "pos_uncertain"
    assert order["hub"]["status"] == "UNKNOWN"
    assert order["draft"]["hub"]["external_id"] == f"call-{sid}"  # how staff find it on the POS
    # locked: the same call id can never go out again with a different cart
    assert rt.run_tool(sid, "add_item", PEPPERONI)["error"] == "order_locked"
    before = len(posts(fake, "/integrations/ai-orders"))
    assert submit(rt, sid, v)["error"] == "order_locked"
    assert len(posts(fake, "/integrations/ai-orders")) == before
    assert rt.end_session(sid)["order_status"] == "pos_uncertain"


def test_an_order_the_hub_cannot_price_at_create_goes_back_to_the_caller(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_not_priceable_422")
    r = submit(rt, sid, v)
    assert r["error"] == "not_ready" and r["blocking"]
    assert rt.run_tool(sid, "get_order_status", {})["status"] == "draft"


@pytest.mark.parametrize("answer", ["dearer", "sent_already", "unreadable"])
def test_hub_order_that_differs_from_the_read_back_is_recorded_and_goes_to_a_person(rt, fake, answer):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    other = copy.deepcopy(fake.fixture("create_201")["body"])
    if answer == "dearer":
        other["quote"]["totalCents"] += 250
    elif answer == "sent_already":
        other["status"] = "SENT"
    else:
        other["quote"]["lines"] = []  # an answer we cannot line up with the order
    at_submit(fake, (201, other))
    r = submit(rt, sid, v)
    assert r["error"] == "order_needs_staff" and r["action"] == "transfer"
    assert "sent to the team" not in str(r) and "nothing was placed" not in str(r)
    # The hub has an order: the trace of it must be stored, not rolled back with the error.
    order = stored(rt)
    assert order["status"] == "pos_uncertain"
    assert order["hub"]["order_id"] == other["orderId"]
    assert order["draft"]["hub"]["mismatch"] is True
    assert rt.run_tool(sid, "add_item", PEPPERONI)["error"] == "order_locked"
    assert len(posts(fake, "/integrations/ai-orders")) == 1


def test_the_shop_closing_mid_call_is_caught_at_submit(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    fake.push_fixture("quote_ok_simple")
    fake.push(200, {"now": "2026-11-16T06:00:00.000Z", "timeZone": "America/Los_Angeles", "status": "CLOSED",
                    "acceptingOrders": False, "message": "We're closed right now. We open today at 11:00 AM."})
    r = submit(rt, sid, v)
    assert r["error"] == "store_closed" and "We open today" in r["say"]
    assert not posts(fake, "/integrations/ai-orders")


def test_a_time_that_already_passed_is_refused_when_given(rt, fake):
    sid = start(rt)  # the recorded hub clock is 18:00 Pacific
    assert rt.run_tool(sid, "set_fulfillment", {"requested_time": "17:00"})["error"] == "bad_time"
    assert rt.run_tool(sid, "set_fulfillment", {"requested_time": "19:30"})["ok"]


def test_hub_down_with_no_menu_in_this_process_is_a_transfer_not_a_crash(rt, fake, tmp_path):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    # A second server instance that has never fetched the menu, same database.
    other = Runtime(rt.settings, hub_transport=httpx.MockTransport(fake))
    other.hub.client._sleep = lambda _s: None
    for _ in range(8):
        fake.push_exception(httpx.ConnectError("down"))
    r = other.run_tool(sid, "validate_order", {})
    assert r["ok"] is False and r["error"] == "store_offline" and r["action"] == "transfer"
    del v


def test_test_and_shadow_calls_never_create_a_hub_order_by_default(tmp_path, fake):
    rt = make_rt(tmp_path, fake)  # hub_test_orders off; ai_mode test_only
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake)
    r = submit(rt, sid, v)
    assert r["ok"] and r["status"] == "pending_review"
    assert not posts(fake, "/integrations/ai-orders")
    order = rt.list_orders()[0]
    assert order["hub"]["status"] == "NOT_SENT_TEST_CALL" and order["shadow"] is False


@pytest.mark.parametrize("switched_to", ["test_only", "shadow"])
def test_switching_to_a_test_mode_mid_call_places_nothing_and_never_says_sent(tmp_path, fake, switched_to):
    # The call starts live; an admin switches the AI to a test mode before the caller says yes.
    # No order goes to the shop, so the caller must not hear "sent": a person takes over.
    rt = make_rt(tmp_path, fake)  # hub_test_orders off
    rt.set_setting("ai_mode", "ai_first_with_transfer", "owner", "admin")
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    rt.set_setting("ai_mode", switched_to, "owner", "admin")
    at_submit(fake)
    r = submit(rt, sid, v)
    assert r["error"] == "ai_test_mode" and r["action"] == "transfer"
    assert "sent to the team" not in r.get("say", "") and "can't place" in r["say"]
    assert not posts(fake, "/integrations/ai-orders")
    assert stored_status(rt, sid) == "draft"


def test_a_live_call_still_creates_the_order_when_the_mode_stays_live(tmp_path, fake):
    rt = make_rt(tmp_path, fake)  # hub_test_orders off
    rt.set_setting("ai_mode", "ai_first_with_transfer", "owner", "admin")
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    assert submit(rt, sid, v)["ok"]
    assert len(posts(fake, "/integrations/ai-orders")) == 1


def test_hang_up_before_yes_sends_nothing(rt, fake):
    sid = start(rt)
    ready_order(rt, fake, sid)
    assert rt.end_session(sid)["order_status"] == "abandoned"
    assert not posts(fake, "/integrations/ai-orders")


def test_the_key_and_the_phone_never_reach_the_logs(rt, fake, caplog):
    caplog.set_level("DEBUG")
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    assert submit(rt, sid, v)["ok"]
    assert KEY not in caplog.text and "8315550100" not in caplog.text


def test_asking_for_a_person_before_any_item_does_not_crash(rt, fake):
    sid = start(rt)
    r = rt.run_tool(sid, "request_human", {"reason": "caller asked for a person"})
    assert r["ok"] and r["action"] == "transfer" and r["handoff_summary"] == {"items": [], "free": []}


def test_the_order_note_is_read_back(rt, fake):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", PEPPERONI)["ok"]
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "order_instructions": "peanut allergy"})["ok"]
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "phone": "8315550100",
                                              "confirm_phone": "8315550100"})["ok"]
    fake.push_fixture("quote_ok_simple")
    assert "peanut allergy" in rt.run_tool(sid, "validate_order", {})["replay_text"]


def test_an_unconfirmed_order_is_never_called_sent_afterwards(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, httpx.ReadTimeout("slow"), httpx.ReadTimeout("slow"))
    assert submit(rt, sid, v)["error"] == "order_needs_staff"
    for answer in (rt.run_tool(sid, "get_order_status", {}), rt.run_tool(sid, "add_item", PEPPERONI)):
        assert "sent to the team" not in answer["say"] and "wasn't able to confirm" in answer["say"]


# ---------------------------------------------------------------- through the ordering service (the relay)
def relay_error(status, code, retryable=False):
    return (status, {"error": {"code": code, "message": code.lower(), "retryable": retryable, "requestId": "r1"}})


def test_relay_withdrew_the_order_nothing_was_placed_and_it_can_be_tried_again(rt, fake):
    """409 AI_ORDER_NOT_PLACED: the shop's hub never took it. Certain, so the order stays a draft."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, relay_error(409, "AI_ORDER_NOT_PLACED"))
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and r["action"] == "transfer"
    assert "nothing was placed" in r["message"] and "sent to the team" not in str(r)
    assert len(posts(fake, "/integrations/ai-orders")) == 1  # a 409 is not retried
    assert rt.run_tool(sid, "get_order_status", {})["status"] == "draft"


def test_relay_says_the_shop_is_offline_at_create_nothing_was_placed(rt, fake):
    """503 AI_STORE_OFFLINE on a create is definite, unlike any other 5xx."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    offline = relay_error(503, "AI_STORE_OFFLINE", retryable=True)
    at_submit(fake, offline, offline)
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and "nothing was placed" in r["message"]
    assert stored_status(rt, sid) == "draft"


def test_relay_could_not_confirm_is_unknown_not_nothing_placed(rt, fake):
    """504 AI_ORDER_UNCONFIRMED: the hub claimed it and has not answered. It may be on the POS."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    late = relay_error(504, "AI_ORDER_UNCONFIRMED", retryable=True)
    at_submit(fake, late, late)
    r = submit(rt, sid, v)
    assert r["error"] == "order_needs_staff" and r["action"] == "transfer"
    assert "nothing was placed" not in str(r) and "sent to the team" not in str(r)
    assert stored_status(rt, sid) == "pos_uncertain"


def test_relay_price_changed_goes_back_to_a_new_read_back(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, relay_error(409, "AI_ORDER_PRICE_CHANGED"))
    r = submit(rt, sid, v)
    assert r["error"] == "replay_mismatch" and "action" not in r
    assert stored_status(rt, sid) == "draft"


def test_a_create_is_given_longer_than_the_quick_calls(tmp_path, fake):
    rt = make_rt(tmp_path, fake)
    assert rt.hub.client._create_timeout.read == 10.0
    assert rt.hub.client._http.timeout.read == 4.0


# ---------------------------------------------------------------- the caller's yes is a real caller turn
def ready_order_at(rt, fake, sid, turn):
    """ready_order, with the worker reporting how many times the caller has spoken so far."""
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", PEPPERONI, caller_turn=turn)["ok"]
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP"},
                       caller_turn=turn)["ok"]
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "phone": "8315550100",
                                              "confirm_phone": "8315550100"}, caller_turn=turn)["ok"]
    fake.push_fixture("quote_ok_simple")
    v = rt.run_tool(sid, "validate_order", {}, caller_turn=turn)
    assert v["ready"], v
    return v


def submit_at(rt, sid, v, turn):
    return rt.run_tool(sid, "submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes"},
                       caller_turn=turn)


def test_no_submit_when_the_caller_has_not_spoken_since_the_read_back(rt, fake):
    sid = start(rt)
    v = ready_order_at(rt, fake, sid, 4)
    fake.push_fixture("quote_ok_simple")
    r = submit_at(rt, sid, v, 4)  # the model went straight from the read-back to the submit
    assert r["error"] == "consent_missing"
    assert not posts(fake, "/integrations/ai-orders")
    # once the caller has answered, the same read-back can be sent
    at_submit(fake, "create_201")
    r = submit_at(rt, sid, v, 5)
    assert r["ok"] and r["status"] == "pending_review"
    assert len(posts(fake, "/integrations/ai-orders")) == 1


def test_a_check_that_was_not_read_out_cannot_borrow_a_later_caller_turn(rt, fake):
    sid = start(rt)
    v = ready_order_at(rt, fake, sid, 3)  # checked, but the model asked "anything else?" instead
    fake.push_fixture("quote_ok_simple")
    again = rt.run_tool(sid, "validate_order", {}, caller_turn=4)  # caller: "no, that's it"
    assert again["replay_token"] == v["replay_token"]
    fake.push_fixture("quote_ok_simple")
    assert submit_at(rt, sid, again, 4)["error"] == "consent_missing"  # read back and sent in one step
    assert not posts(fake, "/integrations/ai-orders")
    at_submit(fake, "create_201")
    assert submit_at(rt, sid, again, 5)["ok"]


def test_a_real_phone_call_must_count_caller_turns(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid, turn=None)  # a worker that sends no count
    fake.push_fixture("quote_ok_simple")
    assert submit(rt, sid, v, turn=None)["error"] == "consent_missing"
    assert not posts(fake, "/integrations/ai-orders")


def test_a_scripted_test_call_that_counts_no_turns_can_still_submit(rt, fake):
    sid = rt.create_session("simulator", "+18315550100")["session_id"]
    v = ready_order(rt, fake, sid, turn=None)
    at_submit(fake, "create_201")
    assert submit(rt, sid, v, turn=None)["ok"]  # a test order (the hub marks it so), not a caller's


def test_a_changed_order_needs_a_caller_turn_after_its_own_read_back(rt, fake):
    sid = start(rt)
    ready_order_at(rt, fake, sid, 4)
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dane"}, caller_turn=5)["ok"]  # caller: "it's Dane"
    fake.push_fixture("quote_ok_simple")
    v2 = rt.run_tool(sid, "validate_order", {}, caller_turn=5)
    fake.push_fixture("quote_ok_simple")
    assert submit_at(rt, sid, v2, 5)["error"] == "consent_missing"  # the new read-back has no yes yet
    assert not posts(fake, "/integrations/ai-orders")


def test_a_worker_that_counts_turns_cannot_submit_a_read_back_made_without_a_count(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid, turn=None)  # validated with no turn count
    fake.push_fixture("quote_ok_simple")
    assert submit_at(rt, sid, v, 9)["error"] == "consent_missing"
    assert not posts(fake, "/integrations/ai-orders")


def test_a_submit_without_a_count_cannot_use_a_read_back_made_with_one(rt, fake):
    sid = start(rt)
    v = ready_order_at(rt, fake, sid, 4)
    fake.push_fixture("quote_ok_simple")
    assert submit(rt, sid, v, turn=None)["error"] == "consent_missing"
    assert not posts(fake, "/integrations/ai-orders")


def test_the_tool_endpoint_reads_the_caller_turn_from_its_header(rt, fake):
    from fastapi.testclient import TestClient

    from app.api.main import create_app
    from tests.conftest import AGENT, H
    seen = []
    real = rt.run_tool
    rt.run_tool = lambda sid, name, args, caller_turn=None: seen.append(caller_turn) or real(
        sid, name, args, caller_turn=caller_turn)
    sid = start(rt)
    client = TestClient(create_app(rt.settings, rt))
    token = H(AGENT)
    assert client.post(f"/api/sessions/{sid}/tools/get_order_status", json={},
                       headers={**token, "X-Caller-Turn": "7"}).status_code == 200
    assert client.post(f"/api/sessions/{sid}/tools/get_order_status", json={}, headers=token).status_code == 200
    assert client.post(f"/api/sessions/{sid}/tools/get_order_status", json={},
                       headers={**token, "X-Caller-Turn": "seven"}).status_code == 422
    assert seen == [7, None]


def test_every_line_the_worker_speaks_from_a_transfer_has_a_spanish_twin(rt, fake):
    from app.hub.runtime import OFFLINE_SAY, OFFLINE_SAY_ES, SWITCHED_SAY, SWITCHED_SAY_ES, UNSURE_SAY, UNSURE_SAY_ES
    for en, es in ((OFFLINE_SAY, OFFLINE_SAY_ES), (SWITCHED_SAY, SWITCHED_SAY_ES), (UNSURE_SAY, UNSURE_SAY_ES)):
        assert es.strip() and es != en
    sid = start(rt)
    r = rt.run_tool(sid, "request_human", {"reason": "caller asked"})
    assert r["action"] == "transfer" and r["say_es"].strip() and r["say_es"] != r["say"]


def test_a_shop_that_went_offline_before_the_submit_gives_the_spanish_line_too(rt, fake):
    from app.hub.runtime import OFFLINE_SAY, OFFLINE_SAY_ES
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    fake.push_fixture("quote_ok_simple")
    fake.push(200, {**fake.fixture("status_open")["body"], "status": "NOT_READY", "acceptingOrders": False})
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and r["say"] == OFFLINE_SAY and r["say_es"] == OFFLINE_SAY_ES


# ---------------------------------------------------------------- a hang-up during the submit
def _order_row(sid):
    from sqlalchemy import select

    from app.db import models as m
    from app.db.session import db
    with db() as s:
        o = s.scalar(select(m.Order).where(m.Order.session_id == sid))
        return o.status, o.draft


def test_ending_the_call_keeps_the_order_row_and_its_stored_draft_in_step(rt, fake):
    sid = start(rt)
    ready_order(rt, fake, sid)
    assert rt.end_session(sid)["order_status"] == "abandoned"
    status, draft = _order_row(sid)
    assert status == "abandoned" and draft["status"] == "abandoned"


def test_a_submit_that_arrives_as_the_call_ends_on_another_server_sends_nothing(rt, fake):
    """Two server instances: the hang-up is committed by the other one after this one has seen the call
    as live but before it holds the order. Nothing may go to the shop for an abandoned order."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    other = Runtime(rt.settings, hub_transport=httpx.MockTransport(fake))  # same database, own locks
    real = rt._rate_ok

    def hang_up_now(s, session_id):  # runs after the "is the call live" check, before the order lock
        ok = real(s, session_id)
        other.end_session(sid)
        return ok
    rt._rate_ok = hang_up_now
    at_submit(fake, "create_201")
    r = submit(rt, sid, v)
    assert r["ok"] is False and r["error"] == "no_session"
    assert not posts(fake, "/integrations/ai-orders")
    assert _order_row(sid)[0] == "abandoned"


def test_ending_the_call_after_the_order_was_sent_changes_nothing_about_the_order(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    assert submit(rt, sid, v)["ok"]
    assert rt.end_session(sid)["order_status"] == "pending_review"
    status, draft = _order_row(sid)
    assert status == "pending_review" and draft["hub"]["order_id"]


def test_a_failure_after_the_shop_stored_the_order_still_leaves_its_trace(rt, fake):
    """The hub has the order, then recording it here fails (a dropped database connection, say). The
    record must not be lost: a person checks the POS, and the caller is never told nothing was placed."""
    from app.hub.runtime import UNSURE_SAY
    sid = start(rt)
    v = ready_order(rt, fake, sid)

    def broken(*a, **k):
        raise RuntimeError("database connection dropped")
    rt._next_pos_order_id = broken
    at_submit(fake, "create_201")
    r = submit(rt, sid, v)
    assert r["ok"] is False and r["error"] == "order_needs_staff" and r["action"] == "transfer"
    assert r["say"] == UNSURE_SAY and "nothing was placed" not in str(r).lower()
    assert len(posts(fake, "/integrations/ai-orders")) == 1
    status, draft = _order_row(sid)
    assert status == "pos_uncertain" and draft["hub"]["external_id"] == f"call-{sid}"
    # locked: the model cannot take or send the order again
    assert rt.run_tool(sid, "add_item", PEPPERONI, caller_turn=3)["error"] == "order_locked"


def test_failing_tool_calls_count_toward_the_rate_limit(tmp_path, fake):
    rt = make_rt(tmp_path, fake, tool_rate_limit_per_minute=5)
    sid = start(rt)
    errors = [rt.run_tool(sid, "remove_item", {"line_id": "nope"}, caller_turn=1)["error"] for _ in range(8)]
    assert errors[-1] == "rate_limited" and errors[0] != "rate_limited"


def test_a_hang_up_between_the_lost_record_and_its_recovery_still_marks_the_order_for_a_person(rt, fake):
    """The record of a sent order is lost, and before it is written again the caller hangs up on another
    server (the order is abandoned there). Staff must still see that the shop may hold it."""
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    other = Runtime(rt.settings, hub_transport=httpx.MockTransport(fake))

    def broken(*a, **k):
        raise RuntimeError("database connection dropped")
    rt._next_pos_order_id = broken
    real = rt._record_sent_order

    def hang_up_first(session_id, sent):
        other.end_session(sid)
        return real(session_id, sent)
    rt._record_sent_order = hang_up_first
    at_submit(fake, "create_201")
    r = submit(rt, sid, v)
    assert r["error"] == "order_needs_staff" and r["action"] == "transfer"
    status, draft = _order_row(sid)
    assert status == "pos_uncertain" and draft["hub"]["external_id"] == f"call-{sid}"


def test_a_lost_record_of_an_order_that_differs_keeps_the_mismatch_flag(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    differs = copy.deepcopy(fake.fixture("create_201")["body"])
    differs["quote"]["totalCents"] += 100  # stored on the hub, but not what the caller agreed to
    seen = {}
    real = rt._record_sent_order
    rt._record_sent_order = lambda session_id, sent: seen.update(sent) or real(session_id, sent)
    real_save = rt._save

    def fail_last(s, order, draft, actor, role, action, data=None, to=None):
        if action == "hub_order_differs":
            raise RuntimeError("database connection dropped")
        return real_save(s, order, draft, actor, role, action, data, to=to)
    rt._save = fail_last
    at_submit(fake, (201, differs))
    r = submit(rt, sid, v)
    assert r["error"] == "order_needs_staff" and seen.get("mismatch") is True


# ---------------------------------------------------------------- a submit always answers in time
def test_a_shop_too_slow_before_the_send_gets_no_order_and_a_person(rt, fake):
    """The worker waits 30 s for a submit. If the checks before the send already took too long, the
    send (up to two tries of 10 s) could outlast that wait: nothing is sent and a person takes over."""
    from app.hub.runtime import OFFLINE_SAY
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    ticks = iter([100.0, 100.0 + rt.settings.hub_submit_preflight_seconds + 0.5])
    rt.hub._clock = lambda: next(ticks)
    at_submit(fake, "create_201")
    r = submit(rt, sid, v)
    assert r["error"] == "store_offline" and r["action"] == "transfer" and r["say"] == OFFLINE_SAY
    assert not posts(fake, "/integrations/ai-orders")
    assert _order_row(sid)[0] == "draft"


def test_the_longest_possible_submit_fits_inside_the_workers_wait(rt):
    from app.voice.backend_client import SLOW_TOOL_TIMEOUT_SECONDS
    st = rt.settings
    from app.hub.client import MAX_RETRY_AFTER_SECONDS
    # one retry of the create and its pause, plus one "busy, retry after" wait that uses up no try
    create_worst = 2 * st.hub_create_timeout_seconds + 0.2 + MAX_RETRY_AFTER_SECONDS
    margin = 3.0  # what is not timed: routing, loading the call, saving the answer, the trip back
    assert st.hub_submit_preflight_seconds + create_worst + margin <= SLOW_TOOL_TIMEOUT_SECONDS["submit_for_review"]
