"""app/hub/cart.py against the recorded answers of the real Cassidy's POS hub."""

from __future__ import annotations

import copy
import json
import re
from pathlib import Path

import pytest

from app.hub.cart import (
    CartError,
    apply_hub_line_ids,
    check_note,
    clarifications_for_agent,
    note_room,
    order_warnings,
    replay_from_quote,
    replay_token,
    to_hub_caller,
    to_hub_cart,
    to_hub_fulfillment,
)
from app.hub.models import HubLine, HubOption

FIXTURES = Path(__file__).parent / "fixtures" / "hub"
PACIFIC = "America/Los_Angeles"


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text())


def opt(option_id: str, action: str = "ADD", portion: str = "WHOLE", replaces: str | None = None) -> HubOption:
    return HubOption(option_id=option_id, action=action, portion=portion, replaces_option_id=replaces)


def norm_mod(m: dict) -> dict:
    return {"action": "ADD", "portion": "WHOLE", **m}


def norm_cart(cart: dict) -> dict:
    """Fill the hub's defaults so two carts that mean the same compare equal."""
    out = copy.deepcopy(cart)
    out.setdefault("declinedComplimentary", [])
    for line in out["lines"]:
        line.setdefault("quantity", 1)
        line["modifiers"] = [norm_mod(m) for m in line.get("modifiers", [])]
        for part in line.get("sections", {}).get("parts", []):
            part["modifiers"] = [norm_mod(m) for m in part.get("modifiers", [])]
    return out


MIXED = [
    HubLine(item_id="pizza_combination", size_id="large", instructions="well done", options=[
        opt("black_olives", "REMOVE"), opt("pepperoni", "EXTRA", "HALF.2"), opt("crust_pan")]),
    HubLine(item_id="pizza_cheese", size_id="large",
            section_items={"HALF.1": "pizza_hawaiian", "HALF.2": "pizza_bbq"},
            options=[opt("mushroom", portion="HALF.2")]),
    HubLine(item_id="wings_10", size_id="regular"),
    HubLine(item_id="soda_2l", size_id="regular", options=[opt("root_beer")]),
]
SIMPLE = [HubLine(item_id="pizza_cheese", size_id="large", options=[opt("pepperoni")])]

CARTS: dict[str, tuple[list[HubLine], bool]] = {
    "quote_ok_mixed": (MIXED, False),
    "quote_ok_simple": (SIMPLE, False),
    "quote_ok_no_ranch": (SIMPLE, True),
    "quote_ok_left_half_topping": (
        [HubLine(item_id="pizza_cheese", size_id="large", options=[opt("pepperoni", portion="HALF.1")])], False),
    "quote_ok_thirds": (
        [HubLine(item_id="pizza_cheese", size_id="large", section_items={"THIRD.1": "pizza_cheese"}, options=[
            opt("pepperoni", portion="THIRD.1"), opt("mushroom", portion="THIRD.2"),
            opt("black_olives", portion="THIRD.3")])], False),
    "quote_ok_sandwich": (
        [HubLine(item_id="sandwich_turkey", size_id="regular", options=[
            opt("sw_swiss"), opt("side_salad"), opt("ranch_dressing"), opt("sw_mayo", "REMOVE")])], False),
    "quote_ok_substitute": (
        [HubLine(item_id="pizza_hawaiian", size_id="large", options=[opt("bacon", "SUBSTITUTE", replaces="ham")])],
        False),
}


# ---- 1. cart -------------------------------------------------------------------------------

@pytest.mark.parametrize("name", sorted(CARTS))
def test_cart_reproduces_recorded_request(name):
    lines, no_ranch = CARTS[name]
    want = fixture(name)["request"]["body"]["cart"]
    assert norm_cart(to_hub_cart(lines, no_ranch=no_ranch)) == norm_cart(want)


def test_cart_omits_defaults_and_empty_fields():
    cart = to_hub_cart(SIMPLE)
    assert "declinedComplimentary" not in cart
    line = cart["lines"][0]
    assert "note" not in line and "lineId" not in line and "sections" not in line
    assert line["modifiers"] == [{"modifierId": "pepperoni"}]


def test_no_ranch_declines_the_complimentary_ranch():
    assert to_hub_cart(SIMPLE, no_ranch=True)["declinedComplimentary"] == ["ranch"]


def test_substitute_carries_replaces_and_others_never_do():
    line = HubLine(item_id="pizza_hawaiian", size_id="large", options=[
        opt("bacon", "SUBSTITUTE", replaces="ham"), opt("pepperoni", "EXTRA", replaces="ham")])
    mods = to_hub_cart([line])["lines"][0]["modifiers"]
    assert mods[0] == {"modifierId": "bacon", "action": "SUBSTITUTE", "replacesModifierId": "ham"}
    assert mods[1] == {"modifierId": "pepperoni", "action": "EXTRA"}


def test_section_without_entry_uses_the_lines_item():
    line = HubLine(item_id="pizza_combination", size_id="large", section_items={"QUARTER.3": "pizza_bbq"})
    parts = to_hub_cart([line])["lines"][0]["sections"]
    assert parts["style"] == "QUARTERS"
    assert [(p["portion"], p["itemId"]) for p in parts["parts"]] == [
        ("Q1", "pizza_combination"), ("Q2", "pizza_combination"), ("Q3", "pizza_bbq"), ("Q4", "pizza_combination")]


def test_whole_option_on_split_pizza_stays_on_the_line_and_section_option_has_no_portion():
    line = HubLine(item_id="pizza_cheese", size_id="large", section_items={"HALF.1": "pizza_hawaiian"}, options=[
        opt("crust_pan"), opt("black_olives", "REMOVE", "HALF.1")])
    out = to_hub_cart([line])["lines"][0]
    assert out["modifiers"] == [{"modifierId": "crust_pan"}]
    left, right = out["sections"]["parts"]
    assert left == {"portion": "LEFT", "itemId": "pizza_hawaiian",
                    "modifiers": [{"modifierId": "black_olives", "action": "REMOVE"}]}
    assert right == {"portion": "RIGHT", "itemId": "pizza_cheese", "modifiers": []}


@pytest.mark.parametrize("line", [
    HubLine(line_id="bad", item_id="pizza_cheese", size_id="large",
            section_items={"HALF.1": "pizza_bbq", "THIRD.2": "pizza_hawaiian"}),
    HubLine(line_id="bad", item_id="pizza_cheese", size_id="large", section_items={"HALF.1": "pizza_bbq"},
            options=[opt("pepperoni", portion="QUARTER.1")]),
    HubLine(line_id="bad", item_id="pizza_cheese", size_id="large",
            options=[opt("pepperoni", portion="HALF.1"), opt("mushroom", portion="THIRD.1")]),
])
def test_mixed_split_styles_raise(line):
    with pytest.raises(CartError) as e:
        to_hub_cart([line])
    assert e.value.code == "mixed_split_styles" and e.value.line_id == "bad" and e.value.message


def test_line_id_only_when_revising():
    lines = [HubLine(item_id="pizza_cheese", size_id="medium", hub_line_id="ai-1",
                     options=[opt("pepperoni"), opt("mushroom")]),
             HubLine(item_id="garlic_twists", size_id="small")]
    assert "lineId" not in to_hub_cart(lines)["lines"][0]
    revised = to_hub_cart(lines, for_revise=True)
    assert norm_cart(revised) == norm_cart(fixture("revise_200")["request"]["body"]["cart"])
    assert "lineId" not in revised["lines"][1]


def test_cart_never_carries_money_or_unknown_fields():
    allowed_line = {"lineId", "itemId", "variantId", "quantity", "modifiers", "sections", "note"}
    allowed_mod = {"modifierId", "action", "portion", "replacesModifierId"}
    for lines, no_ranch in CARTS.values():
        cart = to_hub_cart(lines, no_ranch=no_ranch, for_revise=True)
        assert set(cart) <= {"lines", "declinedComplimentary"}
        for line in cart["lines"]:
            assert set(line) <= allowed_line
            mods = list(line.get("modifiers", []))
            for part in line.get("sections", {}).get("parts", []):
                assert set(part) == {"portion", "itemId", "modifiers"}
                mods += part["modifiers"]
            assert all(set(m) <= allowed_mod for m in mods)


# ---- 2. fulfillment ------------------------------------------------------------------------

def test_fulfillment_asap_has_no_time_or_note():
    for when in ("ASAP", "", "asap"):
        assert to_hub_fulfillment("PICKUP", when, "", now_iso="2026-11-20T01:00:00Z", time_zone=PACIFIC) == {
            "type": "PICKUP"}


def test_fulfillment_later_today_winter_offset():
    # 2026-11-20 17:00 Pacific Standard Time
    out = to_hub_fulfillment("PICKUP", "18:30", " call on arrival ", now_iso="2026-11-21T01:00:00Z",
                             time_zone=PACIFIC)
    assert out == {"type": "PICKUP", "scheduledAt": "2026-11-20T18:30:00-08:00", "note": "call on arrival"}


def test_fulfillment_time_already_passed_is_refused_not_moved_to_tomorrow():
    # The read-back names no day, so a passed time must never quietly become tomorrow.
    with pytest.raises(CartError) as e:
        to_hub_fulfillment("PICKUP", "11:15", "", now_iso="2026-11-20T17:00:00-08:00", time_zone=PACIFIC)
    assert e.value.code == "time_passed"
    with pytest.raises(CartError):  # exactly now counts as passed
        to_hub_fulfillment("PICKUP", "17:00", "", now_iso="2026-11-20T17:00:00-08:00", time_zone=PACIFIC)


def test_fulfillment_summer_offset():
    now = "2026-07-04T19:00:00.000Z"  # noon Pacific Daylight Time
    assert to_hub_fulfillment("PICKUP", "18:30", "", now_iso=now, time_zone=PACIFIC)["scheduledAt"] == (
        "2026-07-04T18:30:00-07:00")


def test_fulfillment_on_the_day_the_clocks_change_uses_the_new_offset():
    # Sunday 2026-11-01, 08:00 PST, hours after the clocks went back.
    out = to_hub_fulfillment("PICKUP", "12:00", "", now_iso="2026-11-01T16:00:00Z", time_zone=PACIFIC)
    assert out["scheduledAt"] == "2026-11-01T12:00:00-08:00"


def test_fulfillment_passes_the_type_through_and_refuses_a_bad_time():
    assert to_hub_fulfillment("DELIVERY", "ASAP", "", now_iso="2026-11-20T01:00:00Z", time_zone=PACIFIC) == {
        "type": "DELIVERY"}
    with pytest.raises(CartError) as e:
        to_hub_fulfillment("PICKUP", "half past six", "", now_iso="2026-11-20T01:00:00Z", time_zone=PACIFIC)
    assert e.value.code == "bad_time"


# ---- 3. caller -----------------------------------------------------------------------------

@pytest.mark.parametrize("phone,want", [
    ("8315550100", "+18315550100"),
    ("(831) 555-0100", "+18315550100"),
    ("+18315550100", "+18315550100"),
    ("1 831 555 0100", "+18315550100"),
    ("+44 20 7946 0958", "+44 20 7946 0958"),
    ("12", None),
    ("", None),
    ("call me maybe", None),
])
def test_caller_phone_forms(phone, want):
    out = to_hub_caller("Dana", phone)
    assert out.get("phone") == want
    assert out["name"] == "Dana"
    if want:
        assert re.fullmatch(r"\+?[0-9 ()-]{7,20}", want)


def test_caller_name_is_the_first_name_only():
    assert to_hub_caller("  Dana  ", "")["name"] == "Dana"
    assert to_hub_caller("Dana Smith", "")["name"] == "Dana"
    assert to_hub_caller("", "8315550100") == {"phone": "+18315550100"}
    assert to_hub_caller("   ", "") == {}
    assert "name" not in to_hub_caller("x" * 61, "")


# ---- 4. note -------------------------------------------------------------------------------

def test_note_room_agrees_with_the_hub():
    said = fixture("create_note_too_long")
    number = int(re.search(r"\d+", said["body"]["error"]["message"]).group())
    name = said["request"]["body"]["caller"]["name"]
    assert (name, number) == ("Dana", 474)
    assert note_room(name) == number
    assert note_room("Alexandria") == 468
    assert len(said["request"]["body"]["fulfillment"]["note"]) > number


def test_check_note_refuses_and_never_cuts():
    check_note("Dana", "x" * 474)
    check_note("Dana", "")
    with pytest.raises(CartError) as e:
        check_note("Dana", "x" * 475)
    assert e.value.code == "note_too_long" and "474" in e.value.message


# ---- 5. read-back --------------------------------------------------------------------------

def money(text: str) -> list[str]:
    return re.findall(r"\$[\d,]+\.\d\d", text)


def test_replay_mixed_is_built_from_the_quote():
    quote = fixture("quote_ok_mixed")["body"]
    text = replay_from_quote(quote, order_type="PICKUP", requested_time="ASAP", first_name="Dana",
                             phone_last4="0100", no_ranch=False, estimate=False)
    low = text.lower()
    for item in ("large combination", "half hawaiian", "half bbq", "buffalo wings, 10 pc", "2 liter soda",
                 "root beer", "pan"):
        assert item in low, item
    assert "no black olives" in low
    assert "extra pepperoni on the right half" in low
    assert "mushroom on the right half" in low
    assert "well done" in low
    assert "3 free ranch" in low
    assert "carryout" in low and "as soon as possible" in low and "Dana" in text and "ending 0100" in text
    total = quote["totalCents"]
    spoken = f"${total // 100}.{total % 100:02d}"
    assert f"The total is {spoken} including tax." in text
    assert money(text) == [spoken]  # the hub's total and no other amount
    assert "½" not in text and "XTRA" not in text and "NO BLACK" not in text


def test_replay_estimate_wording_for_a_placeholder_menu():
    quote = fixture("quote_ok_simple")["body"]
    text = replay_from_quote(quote, order_type="PICKUP", requested_time="18:30", first_name="Dana",
                             phone_last4="", no_ranch=False, estimate=True)
    assert "The estimated total is $27.43 including tax." in text
    assert "The total is" not in text
    assert "at 6:30 PM" in text and "1 Large Cheese Pizza with Pepperoni" in text
    assert "1 free Ranch" in text and "ending" not in text


def test_replay_says_nothing_about_a_declined_ranch():
    quote = fixture("quote_ok_no_ranch")["body"]
    text = replay_from_quote(quote, order_type="PICKUP", requested_time="ASAP", first_name="Dana",
                             phone_last4="0100", no_ranch=True)
    assert "ranch" not in text.lower()


def test_replay_portions_thirds_substitute_and_sandwich():
    kw = dict(order_type="PICKUP", requested_time="ASAP", first_name="Dana", phone_last4="0100", no_ranch=False)
    thirds = replay_from_quote(fixture("quote_ok_thirds")["body"], **kw)
    assert "one third Cheese Pizza" in thirds and "⅓" not in thirds
    assert "Pepperoni on the first third" in thirds and "Black Olives on the last third" in thirds
    left = replay_from_quote(fixture("quote_ok_left_half_topping")["body"], **kw)
    assert "Pepperoni on the left half" in left
    sub = replay_from_quote(fixture("quote_ok_substitute")["body"], **kw).lower()
    assert "no ham" in sub and "substitute bacon" in sub
    sandwich = replay_from_quote(fixture("quote_ok_sandwich")["body"], **kw).lower()
    assert "turkey sandwich" in sandwich and "swiss cheese" in sandwich and "no mayo" in sandwich
    assert "free" not in sandwich


def test_replay_action_words_quantity_and_quarters():
    quote = {"totalCents": 123456, "menuVersionId": "v", "complimentary": [], "lines": [{
        "quantity": 2, "variantName": "Large", "itemName": "Cheese Pizza",
        "kitchen": {"name": "Large Cheese Pizza", "modifiers": [
            {"action": "LIGHT", "label": "LIGHT Cheese", "portion": "WHOLE"},
            {"action": "DOUBLE", "label": "DBL Bacon", "portion": "Q2"},
            {"action": "ON_SIDE", "label": "SIDE Ranch", "portion": "WHOLE"}]}}]}
    text = replay_from_quote(quote, order_type="PICKUP", requested_time="ASAP", first_name="Dana",
                             phone_last4="", no_ranch=False)
    assert text.startswith("2 Large Cheese Pizza with light Cheese, double Bacon on quarter 2, Ranch on the side")
    assert "$1,234.56" in text


# ---- 6. consent token ----------------------------------------------------------------------

def test_replay_token_is_stable_and_changes_with_anything_that_matters():
    quote = fixture("quote_ok_mixed")["body"]
    cart = to_hub_cart(MIXED)
    caller = to_hub_caller("Dana", "8315550100")
    ful = to_hub_fulfillment("PICKUP", "ASAP", "", now_iso="2026-11-20T01:00:00Z", time_zone=PACIFIC)
    token = replay_token(cart, caller, ful, quote)
    assert re.fullmatch(r"[0-9a-f]{16}", token)
    # same content, rebuilt and with other key order and other quote details: same token
    again = replay_token(dict(reversed(list(to_hub_cart(MIXED).items()))), dict(caller), dict(ful),
                         {**quote, "warnings": [], "explanation": []})
    assert again == token

    more = copy.deepcopy(MIXED)
    more[3].quantity = 2
    changed = [
        replay_token(to_hub_cart(more), caller, ful, quote),
        replay_token(to_hub_cart(MIXED[:3]), caller, ful, quote),
        replay_token(to_hub_cart(MIXED, no_ranch=True), caller, ful, quote),
        replay_token(cart, to_hub_caller("Dan", "8315550100"), ful, quote),
        replay_token(cart, to_hub_caller("Dana", "8315550101"), ful, quote),
        replay_token(cart, caller, {**ful, "note": "call on arrival"}, quote),
        replay_token(cart, caller, {**ful, "scheduledAt": "2026-11-20T18:30:00-08:00"}, quote),
        replay_token(cart, caller, ful, {**quote, "totalCents": quote["totalCents"] + 1}),
        replay_token(cart, caller, ful, {**quote, "menuVersionId": "another"}),
    ]
    assert token not in changed and len(set(changed)) == len(changed)


# ---- 7. clarifications ---------------------------------------------------------------------

CLARIFY = sorted(p.stem for p in FIXTURES.glob("clarify_*.json"))


def lines_for(body: dict) -> list[HubLine]:
    """Our lines for a recorded request (ids may be ones the hub refuses; that is the point)."""
    return [HubLine(line_id=f"ours{i}", item_id=line["itemId"], size_id=line["variantId"])
            for i, line in enumerate(body["cart"]["lines"])]


@pytest.mark.parametrize("name", CLARIFY)
def test_every_recorded_clarification(name):
    fx = fixture(name)
    lines = lines_for(fx["request"]["body"])
    hub = fx["body"]["clarifications"]
    out = clarifications_for_agent(hub, lines)
    assert len(out) == len(hub) >= 1
    for got, c in zip(out, hub):
        index = int(c["path"].split(".")[1])
        assert got["line_id"] == f"ours{index}"
        assert c["lineId"] == f"line-{index + 1}"  # the hub's own numbering agrees with the path
        assert got["problem"] == c["code"] and got["ask"] == c["ask"]
        assert got["choices"] == [o["name"] for o in c["options"]]
        assert got["choice_ids"] == [o["id"] for o in c["options"]]
        assert got["how"] == {
            "replace": "use the caller's pick in place of the item/size/option named",
            "add": "add the caller's pick to this line",
            "keep": f"keep at most {c.get('keep')} of these",
            "none": "ask the caller, then change the order",
        }[c["fix"]]
        assert got["fix"] == c["fix"] and got["path"] == c["path"]
        # ids stay out of everything the LLM would say
        for cid in got["choice_ids"]:
            if cid not in (n.lower() for n in got["choices"]):
                assert cid not in got["how"]


def test_clarification_specifics():
    two = fixture("clarify_two_problems")
    out = clarifications_for_agent(two["body"]["clarifications"], lines_for(two["request"]["body"]))
    assert [c["line_id"] for c in out] == ["ours0", "ours1"]
    assert [c["problem"] for c in out] == ["REQUIRED_GROUP_MISSING", "VARIANT_UNKNOWN"]
    many = fixture("clarify_too_many")
    out = clarifications_for_agent(many["body"]["clarifications"], lines_for(many["request"]["body"]))
    assert out[0]["how"] == "keep at most 1 of these" and out[0]["choices"] == ["Coke", "Sprite"]


def test_clarification_without_a_usable_path_has_no_line():
    c = {"code": "STORE_CLOSED", "message": "closed", "ask": "We are closed.", "fix": "none", "options": []}
    lines = [HubLine(line_id="ours0", item_id="soda_2l", size_id="regular")]
    assert clarifications_for_agent([c], lines)[0]["line_id"] is None
    assert clarifications_for_agent([{**c, "path": "fulfillment.type"}], lines)[0]["line_id"] is None
    assert clarifications_for_agent([{**c, "path": "lines.7.itemId"}], lines)[0]["line_id"] is None
    assert clarifications_for_agent([{**c, "fix": "something_new"}], lines)[0]["how"] == (
        "ask the caller, then change the order")


# ---- 8. hub line ids -----------------------------------------------------------------------

def test_hub_line_ids_after_create_and_revise():
    lines = [HubLine(item_id="pizza_cheese", size_id="large", options=[opt("pepperoni")])]
    created = fixture("create_201")
    assert norm_cart(to_hub_cart(lines)) == norm_cart(created["request"]["body"]["cart"])
    apply_hub_line_ids(lines, created["body"]["quote"]["lines"])
    assert [line.hub_line_id for line in lines] == ["ai-1"]

    revised = fixture("revise_200")
    lines[0].size_id = "medium"
    lines[0].options.append(opt("mushroom"))
    lines.append(HubLine(item_id="garlic_twists", size_id="small"))
    sent = revised["request"]["body"]["cart"]["lines"]
    answered = revised["body"]["quote"]["lines"]
    # the hub answers the lines in the order sent
    assert [(s["itemId"], s["variantId"]) for s in sent] == [(a["itemId"], a["variantId"]) for a in answered]
    assert norm_cart(to_hub_cart(lines, for_revise=True)) == norm_cart(revised["request"]["body"]["cart"])
    apply_hub_line_ids(lines, answered)
    assert [line.hub_line_id for line in lines] == ["ai-1", "ai-2"]


def test_hub_line_ids_refuse_a_different_line_count_without_changing_anything():
    lines = [HubLine(item_id="pizza_cheese", size_id="large"), HubLine(item_id="wings_10", size_id="regular")]
    with pytest.raises(CartError) as e:
        apply_hub_line_ids(lines, [{"lineId": "ai-1"}])
    assert e.value.code == "line_count_mismatch"
    assert [line.hub_line_id for line in lines] == ["", ""]


# ---- sold out: what the hub left off must be told to the caller ----------------------------
# POS Q-80 (2026-11-22): a topping that comes with a pizza and is sold out is left off by the hub,
# and the quote's `warnings` say so (packages/pricing/src/engine/lines.ts). The menu-placeholder
# notice is also a warning, but the read-back already calls the total an estimate.
LEFT_OFF = "No Mushrooms today: it is sold out, so it is left off the Lg Combination"
PLACEHOLDER = "Menu prices are placeholders (not yet verified by the owner)"


def _quote_with_warnings(*warnings: str) -> dict:
    quote = copy.deepcopy(fixture("quote_ok_simple")["body"])
    quote["warnings"] = list(warnings)
    return quote


def test_order_warnings_keep_what_the_hub_left_off_and_drop_the_placeholder_notice():
    assert order_warnings(_quote_with_warnings(PLACEHOLDER, LEFT_OFF)) == [LEFT_OFF]
    assert order_warnings(_quote_with_warnings(PLACEHOLDER)) == []
    assert order_warnings({"ok": True}) == []


def test_replay_tells_the_caller_what_the_hub_left_off():
    text = replay_from_quote(_quote_with_warnings(PLACEHOLDER, LEFT_OFF), order_type="PICKUP", requested_time="ASAP",
                             first_name="Dana", phone_last4="0100", no_ranch=False, estimate=True)
    assert LEFT_OFF in text
    assert PLACEHOLDER not in text
    plain = replay_from_quote(_quote_with_warnings(PLACEHOLDER), order_type="PICKUP", requested_time="ASAP",
                              first_name="Dana", phone_last4="0100", no_ranch=False, estimate=True)
    assert "sold out" not in plain


def test_a_topping_left_off_since_the_read_back_voids_the_yes():
    cart, caller, ful = {"lines": []}, {"name": "Dana"}, {"type": "PICKUP"}
    before = replay_token(cart, caller, ful, _quote_with_warnings(PLACEHOLDER))
    after = replay_token(cart, caller, ful, _quote_with_warnings(PLACEHOLDER, LEFT_OFF))
    assert before != after
    assert before == replay_token(cart, caller, ful, _quote_with_warnings(PLACEHOLDER))


def test_only_what_the_hub_left_off_is_read_to_the_caller():
    other = "Family Deal does not save anything on these items; priced à la carte"
    assert order_warnings(_quote_with_warnings(PLACEHOLDER, other, LEFT_OFF)) == [LEFT_OFF]
