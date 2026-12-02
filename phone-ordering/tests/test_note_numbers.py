"""No phone, card or account number in free text that reaches the shop (review 2026-11-23).

A line note and the order note print on the kitchen ticket, are read back to the caller and are
stored here. A note holding a run of 7 or more digits (spaces, dashes, dots, slashes and
parentheses between the digits ignored) is refused before anything goes to the hub; a first name
may hold no digit at all; the caller's words of consent are kept with each such run replaced by
"[number]". A line break or tab in a note becomes one space, so a note prints as one ticket line.
"""
from __future__ import annotations

import copy

import httpx
import pytest
from sqlalchemy import select

from app.db import models as m
from app.db.session import db
from app.orders import checks
from tests.test_hub_mode import PEPPERONI, at_submit, make_rt, posts, ready_order, start, stored, submit

CARD_OR_PHONE = [
    "card 4111 1111 1111 1111 exp 12/29",
    "call me 831 555 0199",
    "831-555-0199",
    "(831) 555-0199",
    "831.555.0199",
    "831/555/0199",
    "8315550199",
    "+1 831 555 0199",
    "text 555-0199 when it's ready",
    "acct 1234567",
    "call 831\u2013555\u20130199",  # en dashes
    "\uff18\uff13\uff11\uff15\uff15\uff15\uff10\uff11\uff19\uff19",  # full-width digits
]
PIZZA_NOTES = [
    "cut in 12",
    "2 liter",
    "ready at 5:30",
    "10 wings",
    "extra 2 ranch",
    "for 4 people",
    "cut in 12, 2 liter, ready at 5:30, 10 wings, extra 2 ranch, for 4 people",
    "1/2 pepperoni 1/2 sausage",
]


@pytest.fixture
def rt(tmp_path, fake):
    return make_rt(tmp_path, fake, hub_test_orders=True)


def draft_of(sid: str) -> dict:
    with db() as s:
        return s.scalar(select(m.Order).where(m.Order.session_id == sid)).draft


def quotes(fake) -> list:
    return posts(fake, "/integrations/ai-orders/quote")


# ---------------------------------------------------------------- the rule
@pytest.mark.parametrize("text", CARD_OR_PHONE)
def test_a_phone_or_card_number_is_found(text):
    assert checks.has_long_number(text)
    assert checks.redact_numbers(text) != text


@pytest.mark.parametrize("text", [*PIZZA_NOTES, "123456", "order 2 of 3", "box 1 2 3"])
def test_short_numbers_in_pizza_notes_are_not_a_phone_number(text):
    assert not checks.has_long_number(text)
    assert checks.redact_numbers(text) == text


def test_seven_digits_is_the_limit():
    assert not checks.has_long_number("123 456")
    assert checks.has_long_number("123 4567")


def test_each_number_in_spoken_words_becomes_a_marker():
    said = "yes, my number is 831 555 0199, card 4111-1111-1111-1111, for 4 people at 5:30"
    assert checks.redact_numbers(said) == "yes, my number is [number], card [number], for 4 people at 5:30"


def test_a_note_is_put_on_one_line():
    assert checks.one_line(" well done\nno onions\r\n\tthanks ") == "well done no onions thanks"
    assert checks.one_line("crispy \n\n please") == "crispy please"
    assert checks.one_line("a\u2028b\u2029c\x85d") == "a b c d"
    assert checks.one_line("extra  sauce") == "extra  sauce"  # only line breaks and tabs change
    # Other control characters are still refused, not hidden.
    assert [f.code for f in checks.check_text(checks.one_line("bell\x07 ring"), "note", 140)] == ["bad_characters"]


# ---------------------------------------------------------------- refused before the hub hears of it
def test_a_card_number_in_the_order_note_is_refused_and_never_stored(rt, fake):
    sid = start(rt)
    before = len(fake.requests)
    r = rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP",
                                             "order_instructions": "card 4111 1111 1111 1111 exp 12/29"})
    assert r["ok"] is False and r["error"] == "note_has_number"
    assert "phone or card number" in r["message"] and "set_customer" in r["message"]
    assert "4111" not in str(r)
    assert len(fake.requests) == before  # nothing went to the hub
    assert draft_of(sid)["order_instructions"] == ""
    assert draft_of(sid)["fulfillment"]["order_type"] is None  # the whole call is refused


def test_a_phone_number_in_an_item_note_is_refused_and_nothing_is_quoted(rt, fake):
    sid = start(rt)
    r = rt.run_tool(sid, "add_item", {**PEPPERONI, "instructions": "call me 831 555 0199"})
    assert r["ok"] is False and r["error"] == "note_has_number" and "set_customer" in r["message"]
    assert not quotes(fake)
    assert draft_of(sid)["hub_items"] == []


def test_a_number_put_on_an_item_note_later_is_refused_and_nothing_is_quoted(rt, fake):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    line = rt.run_tool(sid, "add_item", PEPPERONI)["line_id"]
    sent = len(quotes(fake))
    r = rt.run_tool(sid, "update_item", {"line_id": line, "instructions": "text 831-555-0199 when ready"})
    assert r["error"] == "note_has_number"
    assert len(quotes(fake)) == sent
    assert draft_of(sid)["hub_items"][0]["instructions"] == ""


@pytest.mark.parametrize("note", PIZZA_NOTES)
def test_pizza_notes_with_short_numbers_go_through_to_the_read_back(rt, fake, note):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", {**PEPPERONI, "instructions": note})["ok"]
    assert quotes(fake)[-1].json["cart"]["lines"][0]["note"] == note
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP",
                                                "order_instructions": note})["ok"]
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "phone": "8315550100",
                                              "confirm_phone": "8315550100"})["ok"]
    fake.push_fixture("quote_ok_simple")
    v = rt.run_tool(sid, "validate_order", {})
    assert v["ready"], v
    assert quotes(fake)[-1].json["fulfillment"]["note"] == note
    assert f'With the note: "{note}".' in v["replay_text"]


# ---------------------------------------------------------------- the name
@pytest.mark.parametrize("name", ["D4na", "Dana 831 555 0100", "8315550100", "Dana2"])
def test_a_digit_in_the_first_name_is_refused(rt, fake, name):
    sid = start(rt)
    r = rt.run_tool(sid, "set_customer", {"first_name": name, "last_name": "Smith"})
    assert r["ok"] is False and r["error"] == "invalid_name"
    assert draft_of(sid)["customer"]["first_name"] == "" and draft_of(sid)["customer"]["last_name"] == ""


@pytest.mark.parametrize("name", ["Dana", "Jos\u00e9", "Mary-Jo", "O'Brien"])
def test_ordinary_first_names_are_fine(rt, fake, name):
    sid = start(rt)
    assert rt.run_tool(sid, "set_customer", {"first_name": name})["ok"]
    assert draft_of(sid)["customer"]["first_name"] == name


# ---------------------------------------------------------------- a draft saved before the check
@pytest.mark.parametrize("where", ["order_instructions", "line", "first_name"])
def test_a_stored_draft_with_a_number_is_neither_read_back_nor_sent(rt, fake, where):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    with db() as s:
        o = s.scalar(select(m.Order).where(m.Order.session_id == sid))
        d = copy.deepcopy(o.draft)
        if where == "order_instructions":
            d["order_instructions"] = "call 831 555 0199"
        elif where == "line":
            d["hub_items"][0]["instructions"] = "call 831 555 0199"
        else:
            d["customer"]["first_name"] = "Dana8315550100"
        o.draft = d
    sent = len(quotes(fake))
    r = rt.run_tool(sid, "validate_order", {})
    want = "invalid_name" if where == "first_name" else "note_has_number"
    assert r["ready"] is False and want in {b["code"] for b in r["blocking"]}
    assert "replay_token" not in r
    r = submit(rt, sid, v)
    assert r["error"] == "not_ready" and want in {b["code"] for b in r["blocking"]}
    assert len(quotes(fake)) == sent and not posts(fake, "/integrations/ai-orders")


# ---------------------------------------------------------------- consent words
def consents(order: dict) -> list[str]:
    return [e["data"]["consent"] for e in order["events"] if "consent" in e["data"]]


def test_a_number_in_the_consent_words_is_replaced_before_it_is_stored(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    r = submit(rt, sid, v, words="yes, my number is 831 555 0100")
    assert r["ok"] and r["status"] == "pending_review"
    order = rt.get_order(stored(rt)["id"])
    assert order["draft"]["confirmations"]["consent_utterance"] == "yes, my number is [number]"
    assert consents(order) == ["yes, my number is [number]"]
    assert "555 0100" not in str(order)


def test_the_consent_words_are_redacted_when_the_create_is_unconfirmed_too(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, httpx.ReadTimeout("slow"), httpx.ReadTimeout("slow"))
    assert submit(rt, sid, v, words="yes 831-555-0100")["error"] == "order_needs_staff"
    order = rt.get_order(stored(rt)["id"])
    assert order["status"] == "pos_uncertain"
    assert order["draft"]["confirmations"]["consent_utterance"] == "yes [number]"
    assert consents(order) == ["yes [number]"]


def test_consent_words_without_a_number_are_kept_as_said(rt, fake):
    sid = start(rt)
    v = ready_order(rt, fake, sid)
    at_submit(fake, "create_201")
    assert submit(rt, sid, v, words="Yes, 2 large for 4 people, that's right.")["ok"]
    order = rt.get_order(stored(rt)["id"])
    assert consents(order) == ["Yes, 2 large for 4 people, that's right."]


# ---------------------------------------------------------------- line breaks
def test_line_breaks_in_a_note_become_spaces_so_it_prints_as_one_line(rt, fake):
    sid = start(rt)
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "add_item", {**PEPPERONI, "instructions": "well done\nno onions"})["ok"]
    assert quotes(fake)[-1].json["cart"]["lines"][0]["note"] == "well done no onions"
    line = draft_of(sid)["hub_items"][0]
    assert line["instructions"] == "well done no onions"
    fake.push_fixture("quote_ok_simple")
    assert rt.run_tool(sid, "update_item", {"line_id": line["line_id"], "instructions": "crispy\r\n\tplease"})["ok"]
    assert quotes(fake)[-1].json["cart"]["lines"][0]["note"] == "crispy please"
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "PICKUP", "tender": "PAY_AT_PICKUP",
                                                "order_instructions": "peanut allergy\nring the bell"})["ok"]
    assert draft_of(sid)["order_instructions"] == "peanut allergy ring the bell"
    assert rt.run_tool(sid, "set_customer", {"first_name": "Dana", "phone": "8315550100",
                                              "confirm_phone": "8315550100"})["ok"]
    fake.push_fixture("quote_ok_simple")
    v = rt.run_tool(sid, "validate_order", {})
    assert v["ready"], v
    assert quotes(fake)[-1].json["fulfillment"]["note"] == "peanut allergy ring the bell"
    assert 'With the note: "peanut allergy ring the bell".' in v["replay_text"]
    assert "\n" not in str(quotes(fake)[-1].json)


@pytest.mark.parametrize("text", ["831, 555, 0199", "4111, 1111, 1111, 1111", "8, 3, 1, 5, 5, 5, 0, 1, 9, 9",
                                  "831_555_0199", "+1 831*555*0199", "831·555·0199"])
def test_numbers_said_digit_by_digit_or_with_other_separators_are_caught(text):
    from app.orders.checks import has_long_number
    assert has_long_number(f"call me at {text} please")


@pytest.mark.parametrize("text", ["2 large, 1 small", "cut in 12, well done", "10 wings, 2 ranch, 1 blue cheese"])
def test_short_numbers_with_commas_still_pass(text):
    from app.orders.checks import has_long_number
    assert not has_long_number(text)
