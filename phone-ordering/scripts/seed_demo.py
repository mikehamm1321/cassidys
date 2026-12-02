"""Seed synthetic demo calls through the real agent API (names/phones are invented).

The backend must be connected to a DEVELOPMENT Cassidy's POS hub. The calls are simulated, so the
hub prices them but nothing is created there (unless the backend runs with HUB_TEST_ORDERS=true).
"""
import os

import httpx

B = os.environ.get("BASE_URL", "http://127.0.0.1:8000")
H = {"Authorization": "Bearer demo-agent-token-0000000"}


def call(phone, items, name, finish=True, **ful):
    sid = httpx.post(f"{B}/api/sessions", json={"channel": "simulator", "caller_number": phone}, headers=H).json()["session_id"]
    t = lambda n, b=None: httpx.post(f"{B}/api/sessions/{sid}/tools/{n}", json=b or {}, headers=H, timeout=20).json()  # noqa: E731
    for it in items:
        t("add_item", it)
    t("set_customer", {"first_name": name, "confirm_phone": phone})
    t("set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP", **ful})
    if finish:
        v = t("validate_order")
        t("submit_for_review", {"replay_token": v["replay_token"], "consent_utterance": "yes, that's right"})
    httpx.post(f"{B}/api/sessions/{sid}/end", headers=H)


call("8315550161", [{"item_id": "pizza_cheese", "size_id": "large", "quantity": 2,
                     "options": [{"option_id": "pepperoni"}, {"option_id": "mushroom", "portion": "HALF.1"}]},
                    {"item_id": "soda_2l", "size_id": "regular", "options": [{"option_id": "coke"}]}], "Jordan")
call("8315550162", [{"item_id": "pizza_combination", "size_id": "xlarge"},
                    {"item_id": "breadsticks", "size_id": "regular"}], "Alex", requested_time="19:30")
call("8315550163", [{"item_id": "pizza_hawaiian", "size_id": "medium"}], "Sam", finish=False)
print("seeded 2 orders handed to the team + 1 abandoned call")
