"""HubClient against FakeHub (recorded real hub answers in tests/fixtures/hub)."""
from __future__ import annotations

import logging

import httpx
import pytest

from app.hub.client import HubClient, HubError, HubNotPriceable, HubRateLimited, HubUnavailable
from tests.hub_fake import FakeHub

KEY = "unit-test-key-9f3a7c"  # not shaped like a real hub key on purpose
# Ids come from the recordings, never typed in: re-recording against a hub makes new ones.
_REC = FakeHub()
ORDER_ID = _REC.fixture("create_201")["body"]["orderId"]
CREATE_KEY = _REC.fixture("create_201")["request"]["idempotency_key"]
REVISE_KEY = _REC.fixture("revise_200")["request"]["idempotency_key"]
CANCEL_KEY = _REC.fixture("cancel_200")["request"]["idempotency_key"]
MENU = "/integrations/ai/menu-schema"


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def fake() -> FakeHub:
    return FakeHub()


@pytest.fixture
def sleeps() -> list[float]:
    return []


@pytest.fixture
def clock() -> Clock:
    return Clock()


@pytest.fixture
def client(fake, sleeps, clock) -> HubClient:
    return HubClient(
        "http://hub.test", KEY, transport=httpx.MockTransport(fake), sleep=sleeps.append, clock=clock
    )


def req_body(fake: FakeHub, name: str) -> dict:
    return fake.fixture(name)["request"]["body"]


def call_fixture(client: HubClient, fake: FakeHub, name: str):
    """Replay a fixture's request through the matching client method."""
    req = fake.fixture(name)["request"]
    path, body = req["path"], req.get("body") or {}
    if path == "/integrations/whoami":
        return client.whoami()
    if path == "/integrations/ai-orders/quote":
        return client.quote(body["fulfillment"], body["cart"])
    if path == "/integrations/ai-orders":
        return client.create(body["externalOrderId"], body["caller"], body["fulfillment"], body["cart"])
    order_id, action = path.split("/")[-2:]
    if action == "revise":
        return client.revise(order_id, body["expectedRevision"], body["fulfillment"], body["cart"], req["idempotency_key"])
    if action == "cancel":
        return client.cancel(order_id, body["expectedRevision"], body["reason"], req["idempotency_key"])
    raise AssertionError(f"no client method for {path}")


# ---- reads ---------------------------------------------------------------------------


def test_whoami_and_status(client, fake):
    assert client.whoami()["scope"] == "ai-orders"
    status = client.status()
    assert status["status"] == "OPEN" and status["acceptingOrders"] is True
    assert [r.path for r in fake.requests] == ["/integrations/whoami", "/integrations/ai-orders/status"]
    assert all(r.headers["x-api-key"] == KEY for r in fake.requests)


def test_base_url_may_already_end_in_v1(fake):
    c = HubClient("http://hub.test/v1/", KEY, transport=httpx.MockTransport(fake))
    assert c.whoami()["name"]
    assert fake.requests[0].path == "/integrations/whoami"


def test_menu_cached_within_ttl(client, fake, clock):
    assert client.menu_etag is None
    first = client.menu_schema()
    assert first["items"] and client.menu_etag == fake.menu_etag
    clock.now += 29
    assert client.menu_schema() is first
    assert len(fake.requests) == 1
    assert "if-none-match" not in fake.requests[0].headers


def test_menu_revalidates_after_ttl_and_takes_304(client, fake, clock):
    first = client.menu_schema()
    clock.now += 31
    assert client.menu_schema() is first
    assert len(fake.requests) == 2
    assert fake.requests[1].headers["if-none-match"] == fake.menu_etag
    clock.now += 5  # the 304 restarted the TTL
    client.menu_schema()
    assert len(fake.requests) == 2


def test_menu_replaced_when_etag_changes(client, fake, clock):
    client.menu_schema()
    clock.now += 31
    fake.push(200, {"version": 99, "items": []}, {"etag": '"ai-menu-v1-new"'})
    assert client.menu_schema() == {"version": 99, "items": []}
    assert client.menu_etag == '"ai-menu-v1-new"'


def test_menu_offline_with_cache_returns_cache(client, fake, clock):
    first = client.menu_schema()
    clock.now += 31
    for _ in range(3):
        fake.push_exception(httpx.ConnectError("refused"))
    assert client.menu_schema() is first
    assert len(fake.requests) == 4
    assert client.menu_schema() is first  # and does not hammer the hub again inside the TTL
    assert len(fake.requests) == 4


def test_menu_offline_without_cache_raises(client, fake):
    for _ in range(3):
        fake.push_exception(httpx.ConnectError("refused"))
    with pytest.raises(HubUnavailable):
        client.menu_schema()


def test_quote_ok(client, fake):
    body = req_body(fake, "quote_ok_simple")
    out = client.quote(body["fulfillment"], body["cart"])
    assert out == fake.fixture("quote_ok_simple")["body"]
    assert out["ok"] is True and isinstance(out["totalCents"], int)
    assert fake.requests[0].json == body
    assert "idempotency-key" not in fake.requests[0].headers


def test_quote_with_clarifications_is_returned_not_raised(client, fake):
    out = call_fixture(client, fake, "clarify_two_problems")
    assert out["ok"] is False
    assert len(out["clarifications"]) == 2 and out["errors"]


# ---- writes --------------------------------------------------------------------------


def test_create_sends_idempotency_key_equal_to_external_id(client, fake):
    body = req_body(fake, "create_201")
    out = client.create(body["externalOrderId"], body["caller"], body["fulfillment"], body["cart"])
    assert out["orderId"] == ORDER_ID and out["revision"] == 1 and out["status"] == "WAITING_FOR_STAFF"
    sent = fake.requests[0]
    assert sent.method == "POST" and sent.path == "/integrations/ai-orders"
    assert sent.headers["idempotency-key"] == body["externalOrderId"] == sent.json["externalOrderId"]
    assert sent.json == body


def test_create_retry_after_timeout_reuses_the_same_key(client, fake, sleeps):
    fake.push_exception(httpx.ReadTimeout("slow"))
    out = call_fixture(client, fake, "create_201")
    assert out["status"] == "WAITING_FOR_STAFF"
    assert len(fake.requests) == 2
    assert {r.headers["idempotency-key"] for r in fake.requests} == {CREATE_KEY}
    assert fake.requests[0].json == fake.requests[1].json
    assert sleeps == [0.2]


def test_create_retries_idempotency_in_progress(client, fake, sleeps):
    in_progress = {"error": {"code": "IDEMPOTENCY_IN_PROGRESS", "message": "running", "retryable": True, "requestId": "r-1"}}
    fake.push(409, in_progress)
    fake.push(409, in_progress)
    assert call_fixture(client, fake, "create_201")["orderId"] == ORDER_ID
    assert len(fake.requests) == 3
    assert {r.headers["idempotency-key"] for r in fake.requests} == {CREATE_KEY}
    assert sleeps == [0.2, 0.5]


def test_idempotency_in_progress_that_never_clears_is_a_plain_error(client, fake):
    for _ in range(3):
        fake.push(409, {"error": {"code": "IDEMPOTENCY_IN_PROGRESS", "message": "running", "retryable": True}})
    with pytest.raises(HubError) as info:
        call_fixture(client, fake, "create_201")
    assert info.value.code == "IDEMPOTENCY_IN_PROGRESS" and info.value.retryable is True
    assert len(fake.requests) == 3


@pytest.mark.parametrize("name", ["create_not_priceable_422", "revise_not_priceable_422"])
def test_not_priceable_carries_clarifications(client, fake, name):
    with pytest.raises(HubNotPriceable) as info:
        call_fixture(client, fake, name)
    err = info.value
    assert err.status == 422 and err.code == "ORDER_NOT_PRICEABLE"
    assert err.clarifications[0]["code"] == "REQUIRED_GROUP_MISSING" and err.clarifications[0]["ask"]
    assert err.errors[0]["groupId"] == "two_liter_flavor"
    assert err.request_id
    assert len(fake.requests) == 1  # a 4xx is never retried


def test_revise_and_cancel_happy_path(client, fake):
    rev = call_fixture(client, fake, "revise_200")
    assert rev["revision"] == 2 and rev["status"] == "WAITING_FOR_STAFF"
    can = call_fixture(client, fake, "cancel_200")
    assert can["revision"] == 3 and can["status"] == "CANCELLED"
    assert fake.requests[0].path == f"/integrations/ai-orders/{ORDER_ID}/revise"
    assert fake.requests[0].headers["idempotency-key"] == REVISE_KEY
    assert fake.requests[1].json == {"expectedRevision": 2, "reason": "Caller changed their mind"}
    assert fake.requests[1].headers["idempotency-key"] == CANCEL_KEY


@pytest.mark.parametrize(
    "name,status,code",
    [
        ("error_too_large", 422, "AI_ORDER_TOO_LARGE"),
        ("error_not_pickup", 422, "AI_FULFILLMENT_NOT_SUPPORTED"),
        ("error_delivery", 422, "AI_FULFILLMENT_NOT_SUPPORTED"),
        ("error_coupon", 400, "VALIDATION_FAILED"),
        ("create_changed_body", 422, "IDEMPOTENCY_KEY_REUSED"),
        ("create_note_too_long", 400, "AI_NOTE_TOO_LONG"),
        ("create_bad_phone", 400, "VALIDATION_FAILED"),
        ("revise_stale_revision", 409, "ORDER_REVISION_CONFLICT"),
        ("revise_after_cancel_409", 409, "AI_ORDER_CANCELLED"),
        ("cancel_unknown_order_404", 404, "NOT_FOUND"),
    ],
)
def test_error_fixture_maps_to_plain_hub_error(client, fake, sleeps, name, status, code):
    with pytest.raises(HubError) as info:
        call_fixture(client, fake, name)
    err = info.value
    assert type(err) is HubError
    assert (err.status, err.code, err.retryable) == (status, code, False)
    assert err.request_id == fake.fixture(name)["body"]["error"]["requestId"]
    assert err.message and code in str(err)
    assert len(fake.requests) == 1 and sleeps == []


def test_error_details_are_exposed(client, fake):
    with pytest.raises(HubError) as info:
        call_fixture(client, fake, "revise_stale_revision")
    assert info.value.details == {"actualRevision": 2, "expectedRevision": 1}
    with pytest.raises(HubError) as info:
        call_fixture(client, fake, "error_too_large")
    assert info.value.details["items"] == 20


def test_auth_invalid_and_missing():
    fake = FakeHub(api_key="the-right-key")
    wrong = HubClient("http://hub.test", KEY, transport=httpx.MockTransport(fake))
    with pytest.raises(HubError) as info:
        wrong.whoami()
    assert (info.value.status, info.value.code) == (401, "INTEGRATION_KEY_INVALID")
    assert type(info.value) is HubError

    resp = httpx.Client(transport=httpx.MockTransport(fake)).get("http://hub.test/v1/integrations/whoami")
    assert resp.status_code == 401 and resp.json()["error"]["code"] == "INTEGRATION_KEY_REQUIRED"


# ---- rate limit, 5xx, offline --------------------------------------------------------

RATE_LIMITED = {"error": {"code": "AI_RATE_LIMITED", "message": "slow down", "retryable": True, "requestId": "r-429"}}


def test_429_short_retry_after_waits_once_then_succeeds(client, fake, sleeps):
    fake.push(429, RATE_LIMITED, {"Retry-After": "1"})
    assert call_fixture(client, fake, "quote_ok_simple")["ok"] is True
    assert sleeps == [1.0] and len(fake.requests) == 2


def test_429_long_retry_after_raises_without_waiting(client, fake, sleeps):
    fake.push(429, RATE_LIMITED, {"Retry-After": "30"})
    with pytest.raises(HubRateLimited) as info:
        call_fixture(client, fake, "create_201")
    assert info.value.retry_after == 30.0 and info.value.code == "AI_RATE_LIMITED"
    assert sleeps == [] and len(fake.requests) == 1


def test_429_twice_raises_after_one_wait(client, fake, sleeps):
    fake.push(429, RATE_LIMITED, {"Retry-After": "2"})
    fake.push(429, RATE_LIMITED, {"Retry-After": "2"})
    with pytest.raises(HubRateLimited):
        call_fixture(client, fake, "quote_ok_simple")
    assert sleeps == [2.0] and len(fake.requests) == 2


def test_429_without_retry_after_raises(client, fake, sleeps):
    fake.push(429, RATE_LIMITED)
    with pytest.raises(HubRateLimited) as info:
        client.status()
    assert info.value.retry_after is None and sleeps == []


UNAVAILABLE = {"error": {"code": "ORDERS_UNAVAILABLE", "message": "starting", "retryable": True, "requestId": "r-503"}}


def test_503_then_success(client, fake, sleeps):
    fake.push(503, UNAVAILABLE)
    assert client.status()["status"] == "OPEN"
    assert sleeps == [0.2] and len(fake.requests) == 2


def test_503_on_create_then_success_keeps_key(client, fake):
    fake.push(503, UNAVAILABLE)
    assert call_fixture(client, fake, "create_201")["orderId"] == ORDER_ID
    assert [r.headers["idempotency-key"] for r in fake.requests] == [CREATE_KEY] * 2


def test_persistent_503_is_unavailable_with_code(client, fake, sleeps):
    for _ in range(3):
        fake.push(503, UNAVAILABLE)
    with pytest.raises(HubUnavailable) as info:
        client.status()
    assert (info.value.status, info.value.code, info.value.request_id) == (503, "ORDERS_UNAVAILABLE", "r-503")
    assert sleeps == [0.2, 0.5] and len(fake.requests) == 3


def test_persistent_timeout_is_unavailable(client, fake, sleeps):
    for _ in range(3):
        fake.push_exception(httpx.ConnectTimeout("no answer"))
    with pytest.raises(HubUnavailable) as info:
        call_fixture(client, fake, "create_201")
    assert info.value.status is None and info.value.retryable is True
    assert len(fake.requests) == 3 and sleeps == [0.2, 0.5]
    assert {r.headers["idempotency-key"] for r in fake.requests} == {CREATE_KEY}


def test_non_json_answer_is_unavailable(client, fake):
    for _ in range(3):
        fake.push(502, "<html>Bad Gateway</html>")
    with pytest.raises(HubUnavailable) as info:
        client.whoami()
    assert info.value.status == 502


# ---- transcript ----------------------------------------------------------------------


def test_transcript_off_returns_none(client, fake):
    lines = req_body(fake, "transcript_off_403")["lines"]
    assert client.transcript(ORDER_ID, lines) is None
    assert fake.requests[0].path == f"/integrations/ai-orders/{ORDER_ID}/transcript"
    assert fake.requests[0].json == {"lines": lines}


def test_transcript_receipt_and_no_retry(client, fake, sleeps):
    fake.push(201, {"orderId": ORDER_ID, "lines": 2})
    assert client.transcript(ORDER_ID, [{"speaker": "CALLER", "text": "hi"}]) == {"orderId": ORDER_ID, "lines": 2}
    fake.push_exception(httpx.ReadTimeout("slow"))
    with pytest.raises(HubUnavailable):
        client.transcript(ORDER_ID, [{"speaker": "CALLER", "text": "hi"}])
    assert len(fake.requests) == 2 and sleeps == []


# ---- secrets and input checks --------------------------------------------------------


def test_key_and_caller_never_logged_or_in_exceptions(client, fake, caplog):
    caplog.set_level(logging.DEBUG)
    errors: list[Exception] = []
    call_fixture(client, fake, "create_201")
    client.menu_schema()
    for name in ("create_not_priceable_422", "create_bad_phone", "error_too_large"):
        with pytest.raises(HubError) as info:
            call_fixture(client, fake, name)
        errors.append(info.value)
    for _ in range(3):
        fake.push_exception(httpx.ConnectError(f"cannot reach hub with {KEY}"))
    with pytest.raises(HubUnavailable) as info:
        call_fixture(client, fake, "create_201")
    errors.append(info.value)

    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert any(r.name == "cassidys.hub.client" for r in caplog.records)
    assert "requestId=" in logged and "ORDER_NOT_PRICEABLE" in logged
    everything = logged + "\n".join(f"{e} {e!r} {e.__cause__!r}" for e in errors)
    for secret in (KEY, "555 0100", "Dana", "call on arrival"):
        assert secret not in everything


@pytest.mark.parametrize("bad", ["", "has space", "x" * 81, "slash/id", "ümlaut", None])
def test_invalid_external_order_id(client, fake, bad):
    with pytest.raises(ValueError):
        client.create(bad, {"name": "A"}, {"type": "PICKUP"}, {"lines": []})
    assert fake.requests == []


def test_longest_valid_external_order_id_is_sent(client, fake):
    fake.push_fixture("create_201")
    client.create("a" * 80, {"name": "A"}, {"type": "PICKUP"}, {"lines": []})
    assert fake.requests[0].headers["idempotency-key"] == "a" * 80


@pytest.mark.parametrize("reason", ["", "x" * 185])
def test_invalid_cancel_reason(client, fake, reason):
    with pytest.raises(ValueError):
        client.cancel(ORDER_ID, 1, reason, "k-1")
    assert fake.requests == []


def test_bad_order_id_or_idempotency_key(client, fake):
    with pytest.raises(ValueError):
        client.cancel("../whoami", 1, "changed mind", "k-1")
    with pytest.raises(ValueError):
        client.revise(ORDER_ID, 1, {"type": "PICKUP"}, {"lines": []}, "")
    assert fake.requests == []


# ---- the fake itself -----------------------------------------------------------------


def test_fake_matches_any_order_id_by_action_and_body(client, fake):
    body = req_body(fake, "cancel_200")
    out = client.cancel("11111111-2222-3333-4444-555555555555", body["expectedRevision"], body["reason"], "k-9")
    assert out["status"] == "CANCELLED"


def test_fake_unknown_request_is_a_clear_error(client, fake):
    with pytest.raises(HubError) as info:
        client.quote({"type": "PICKUP"}, {"lines": [{"itemId": "nope-not-recorded"}]})
    assert info.value.code == "FAKE_NO_FIXTURE"
