"""Record real answers from a Cassidy's POS hub as JSON fixtures for tests.

Run against a DEVELOPMENT hub only (it creates and cancels test orders):
    HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=cpk_... \
        .venv/bin/python scripts/record_hub_fixtures.py

Writes tests/fixtures/hub/<name>.json, each:
    {"request": {method, path, idempotency_key?, body?}, "status": int,
     "headers": {etag?, retry-after?}, "body": <json>}
The key is never written. Caller details are made up. See docs/POS_INTEGRATION.md.
"""
from __future__ import annotations

import json
import os
import re
import sys
import uuid
from pathlib import Path

import httpx

OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "hub"
BASE = os.environ.get("HUB_BASE_URL", "http://localhost:4000").rstrip("/")
KEY = os.environ.get("HUB_API_KEY", "")
RUN = uuid.uuid4().hex[:8]  # so a second run does not collide with the first run's orders

PICKUP = {"type": "PICKUP"}


def line(item, variant="regular", **extra):
    return {"itemId": item, "variantId": variant, **extra}


def mod(mid, **extra):
    return {"modifierId": mid, **extra}


def cart(*lines, **extra):
    return {"lines": list(lines), **extra}


GOOD_CART = cart(
    line("pizza_combination", "large", quantity=1, note="well done", modifiers=[
        mod("black_olives", action="REMOVE"),
        mod("pepperoni", action="EXTRA", portion="RIGHT"),
        mod("crust_pan"),
    ]),
    line("pizza_cheese", "large", sections={"style": "HALVES", "parts": [
        {"portion": "LEFT", "itemId": "pizza_hawaiian", "modifiers": []},
        {"portion": "RIGHT", "itemId": "pizza_bbq", "modifiers": [mod("mushroom")]},
    ]}),
    line("wings_10"),
    line("soda_2l", modifiers=[mod("root_beer")]),
)
SIMPLE_CART = cart(line("pizza_cheese", "large", modifiers=[mod("pepperoni")]))
REVISED_CART = cart(
    line("pizza_cheese", "medium", lineId="ai-1", modifiers=[mod("pepperoni"), mod("mushroom")]),
    line("garlic_twists", "small"),
)


def main() -> int:
    if not KEY:
        print("HUB_API_KEY is not set", file=sys.stderr)
        return 2
    OUT.mkdir(parents=True, exist_ok=True)
    client = httpx.Client(base_url=BASE + "/v1", timeout=10)
    auth = {"X-Api-Key": KEY}
    written: list[str] = []

    def rec(name, method, path, body=None, *, key=True, idem=None, headers=None):
        h = dict(auth) if key else {}
        if idem:
            h["Idempotency-Key"] = idem
        h.update(headers or {})
        resp = client.request(method, path, json=body, headers=h)
        try:
            data = resp.json() if resp.content else None
        except ValueError:
            data = resp.text
        fixture = {
            "request": {"method": method, "path": path,
                        **({"idempotency_key": idem} if idem else {}),
                        **({"body": body} if body is not None else {})},
            "status": resp.status_code,
            "headers": {k: resp.headers[k] for k in ("etag", "retry-after") if k in resp.headers},
            "body": data,
        }
        text = json.dumps(fixture, indent=1, ensure_ascii=False, sort_keys=True)
        # whoami answers the key's first characters: keep none of them
        text = re.sub(r"cpk_[A-Za-z0-9_-]+", "cpk_REDACTED", text)
        assert KEY not in text, f"{name}: the key leaked into the fixture"
        (OUT / f"{name}.json").write_text(text + "\n", encoding="utf-8")
        written.append(f"{resp.status_code} {name}")
        return resp, data

    def quote(name, c, fulfillment=PICKUP):
        return rec(name, "POST", "/integrations/ai-orders/quote", {"fulfillment": fulfillment, "cart": c})

    # ---- read-only -----------------------------------------------------------------
    rec("whoami", "GET", "/integrations/whoami")
    rec("auth_missing", "GET", "/integrations/whoami", key=False)
    rec("auth_invalid", "GET", "/integrations/whoami", key=False, headers={"X-Api-Key": "cpk_invalid"})
    rec("status_open", "GET", "/integrations/ai-orders/status")
    resp, _ = rec("menu_schema", "GET", "/integrations/ai/menu-schema", key=False)
    rec("menu_schema_304", "GET", "/integrations/ai/menu-schema", key=False,
        headers={"If-None-Match": resp.headers.get("etag", "")})

    # ---- quotes --------------------------------------------------------------------
    quote("quote_ok_mixed", GOOD_CART)
    quote("quote_ok_simple", SIMPLE_CART)
    quote("quote_ok_no_ranch", {**SIMPLE_CART, "declinedComplimentary": ["ranch"]})
    quote("quote_ok_left_half_topping",
          cart(line("pizza_cheese", "large", modifiers=[mod("pepperoni", portion="LEFT")])))
    quote("quote_ok_thirds", cart(line("pizza_cheese", "large", sections={"style": "THIRDS", "parts": [
        {"portion": "T1", "itemId": "pizza_cheese", "modifiers": [mod("pepperoni")]},
        {"portion": "T2", "itemId": "pizza_cheese", "modifiers": [mod("mushroom")]},
        {"portion": "T3", "itemId": "pizza_cheese", "modifiers": [mod("black_olives")]},
    ]})))
    quote("quote_ok_sandwich", cart(line("sandwich_turkey", modifiers=[
        mod("sw_swiss"), mod("side_salad"), mod("ranch_dressing"), mod("sw_mayo", action="REMOVE")])))
    quote("quote_ok_substitute", cart(line("pizza_hawaiian", "large", modifiers=[
        mod("bacon", action="SUBSTITUTE", replacesModifierId="ham")])))
    # clarifications, one per fix kind where the hub offers it
    quote("clarify_unknown_item", cart(line("bread_sticks")))
    quote("clarify_unknown_size", cart(line("pizza_strawberry", "small")))
    quote("clarify_missing_flavor", cart(line("soda_2l")))
    quote("clarify_missing_sandwich_choices", cart(line("sandwich_ham")))
    quote("clarify_too_many", cart(line("soda_2l", modifiers=[mod("coke"), mod("sprite")])))
    quote("clarify_unknown_topping", cart(line("pizza_cheese", "large", modifiers=[mod("pepperonni")])))
    quote("clarify_personal_split", cart(line("pizza_cheese", "personal", sections={"style": "HALVES", "parts": [
        {"portion": "LEFT", "itemId": "pizza_hawaiian", "modifiers": []},
        {"portion": "RIGHT", "itemId": "pizza_bbq", "modifiers": []},
    ]})))
    quote("clarify_duplicate_topping",
          cart(line("pizza_cheese", "large", modifiers=[mod("pepperoni"), mod("pepperoni")])))
    quote("clarify_two_problems", cart(line("soda_2l"), line("pizza_cheese", "huge")))
    # refusals
    quote("error_not_pickup", SIMPLE_CART, {"type": "DINE_IN"})
    quote("error_delivery", SIMPLE_CART, {"type": "DELIVERY"})
    quote("error_unknown_field_price", cart({**line("pizza_cheese", "large"), "priceCents": 100}))
    quote("error_coupon", {**SIMPLE_CART, "couponCodes": ["LG2OFF"]})
    quote("error_too_large", cart(line("pizza_combination", "xlarge", quantity=20)))
    quote("error_empty_cart", cart())

    # ---- create, replay, revise, cancel ----------------------------------------------
    def create(name, ext, c, *, idem=None, caller=None, fulfillment=PICKUP):
        body = {"externalOrderId": ext, "caller": caller or {"name": "Dana", "phone": "+1 831 555 0100"},
                "fulfillment": fulfillment, "cart": c}
        return rec(name, "POST", "/integrations/ai-orders", body, idem=idem or ext)

    a = f"fixture-{RUN}-a"
    _, made = create("create_201", a, SIMPLE_CART, fulfillment={"type": "PICKUP", "note": "call on arrival"})
    create("create_replay", a, SIMPLE_CART, fulfillment={"type": "PICKUP", "note": "call on arrival"})
    create("create_changed_body", a, GOOD_CART)
    create("create_id_mismatch", f"fixture-{RUN}-x", SIMPLE_CART, idem=f"fixture-{RUN}-other")
    rec("create_no_idempotency_key", "POST", "/integrations/ai-orders",
        {"externalOrderId": f"fixture-{RUN}-n", "caller": {}, "fulfillment": PICKUP, "cart": SIMPLE_CART})
    b = f"fixture-{RUN}-b"
    create("create_not_priceable_422", b, cart(line("soda_2l")))
    create("create_after_fix_201", b, cart(line("soda_2l", modifiers=[mod("coke")])))
    create("create_note_too_long", f"fixture-{RUN}-c", SIMPLE_CART,
           fulfillment={"type": "PICKUP", "note": "x" * 495})
    create("create_bad_phone", f"fixture-{RUN}-d", SIMPLE_CART, caller={"name": "Dana", "phone": "nope"})

    order_id, revision = made["orderId"], made["revision"]
    path = f"/integrations/ai-orders/{order_id}"
    rec("transcript_off_403", "POST", f"{path}/transcript",
        {"lines": [{"speaker": "CALLER", "text": "One large pepperoni."},
                   {"speaker": "AGENT", "text": "Got it."}]})
    _, revised = rec("revise_200", "POST", f"{path}/revise",
                     {"expectedRevision": revision, "fulfillment": PICKUP, "cart": REVISED_CART},
                     idem=f"fixture-{RUN}-rev1")
    rec("revise_stale_revision", "POST", f"{path}/revise",
        {"expectedRevision": revision, "fulfillment": PICKUP, "cart": SIMPLE_CART},
        idem=f"fixture-{RUN}-rev2")
    rec("revise_not_priceable_422", "POST", f"{path}/revise",
        {"expectedRevision": revised["revision"], "fulfillment": PICKUP, "cart": cart(line("soda_2l"))},
        idem=f"fixture-{RUN}-rev3")
    _, cancelled = rec("cancel_200", "POST", f"{path}/cancel",
                       {"expectedRevision": revised["revision"], "reason": "Caller changed their mind"},
                       idem=f"fixture-{RUN}-can1")
    rec("revise_after_cancel_409", "POST", f"{path}/revise",
        {"expectedRevision": cancelled["revision"], "fulfillment": PICKUP, "cart": SIMPLE_CART},
        idem=f"fixture-{RUN}-rev4")
    rec("cancel_unknown_order_404", "POST", f"/integrations/ai-orders/{uuid.uuid4()}/cancel",
        {"expectedRevision": 1, "reason": "x"}, idem=f"fixture-{RUN}-can2")
    # leave no test order waiting on the dev hub
    rec("cancel_second_200", "POST",
        f"/integrations/ai-orders/{json.loads((OUT / 'create_after_fix_201.json').read_text())['body']['orderId']}/cancel",
        {"expectedRevision": 1, "reason": "Fixture clean-up"}, idem=f"fixture-{RUN}-can3")

    print("\n".join(written))
    print(f"{len(written)} fixtures in {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
