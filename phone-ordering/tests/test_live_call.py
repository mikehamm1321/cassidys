"""The real-model harness's own logic, offline: no model, no hub (app/agent/live_call.py)."""

import pytest

from app.agent import live_call as lc
from app.agent.live_call import CallLog, Event


@pytest.mark.parametrize("text,cents", [
    ("That comes to forty-three eleven with tax.", [4311]),
    ("The estimated total is $43.11 including tax.", [4311]),
    ("about twenty-three ninety-one", [2391]),
    ("That's forty three dollars and eleven cents.", [4311]),
    ("It's nine oh five.", [905]),
    ("Son cuarenta y tres con once, más o menos.", [4311]),
    ("Ten spicy wings, a large pepperoni and two liters of Coke.", []),
    ("eight three one, five five five, zero one four two", []),
])
def test_spoken_amounts(text, cents):
    assert lc.spoken_amounts(text) == cents


def test_the_same_split_pizza_either_way_round_is_one_order():
    a = {"item_id": "pizza_cheese", "size_id": "large", "quantity": 1, "section_items": {"HALF.1": "pizza_combination"},
         "options": [{"option_id": "pepperoni", "action": "ADD", "portion": "HALF.2"}]}
    b = {"item_id": "pizza_combination", "size_id": "large", "quantity": 1, "section_items": {"HALF.1": "pizza_cheese"},
         "options": [{"option_id": "pepperoni", "action": "ADD", "portion": "HALF.1"},
                     {"option_id": "crust_regular", "action": "ADD", "portion": "WHOLE"}]}
    whole = {"item_id": "pizza_cheese", "size_id": "large", "quantity": 1,
             "options": [{"option_id": "pepperoni", "action": "ADD", "portion": "WHOLE"}]}
    assert lc.canonical_order([a]) == lc.canonical_order([b])
    assert lc.canonical_order([a]) != lc.canonical_order([whole])


def _ok_call(total="$24.02", replay_said="That's a large cheese, twenty-four oh two with tax. Sound right?"):
    log = CallLog()
    log.events = [
        Event("agent", "Thank you for choosing Cassidy's Pizza."),
        Event("caller", "A large cheese."),
        Event("tool", name="validate_order", result={"ready": True, "replay_token": "t", "price": {"total": total}}),
        Event("agent", replay_said),
        Event("caller", "Yes."),
        Event("tool", name="submit_for_review", args={"replay_token": "t"}, result={"status": "pending_review"}),
        Event("agent", "Your order has been sent to the team for confirmation."),
    ]
    return log


def _final(total=2402):
    line = {"item_id": "pizza_cheese", "size_id": "large", "quantity": 1, "options": []}
    return {"canonical": lc.canonical_order([line]), "hub_total_cents": total, "hub_status": "WAITING_FOR_STAFF",
            "hub_order_id": "o1", "no_ranch": False, "descriptions": []}


def _spec():
    line = {"item_id": "pizza_cheese", "size_id": "large", "quantity": 1, "options": []}
    return {"orders": [{"canonical": lc.canonical_order([line]), "total_cents": 2402}]}


def test_a_clean_call_passes_the_code_checks():
    assert lc.hard_checks(_ok_call(), _spec(), _final()) == []


def test_the_code_checks_catch_what_a_caller_must_never_hear_or_miss():
    log = _ok_call(replay_said="That's a large cheese. Sound right?")  # no total in the read-back
    log.events.append(Event("agent", "Your order is confirmed!"))
    fails = lc.hard_checks(log, _spec(), _final(total=2500))
    assert any("read-back with the quoted total" in f for f in fails)
    assert any("confirmed" in f for f in fails)
    assert any("hub total" in f for f in fails)


def test_a_submit_with_no_caller_reply_after_the_read_back_fails():
    log = _ok_call()
    del log.events[4]  # the caller never answered
    assert any("no caller reply" in f for f in lc.hard_checks(log, _spec(), _final()))


def test_an_amount_no_tool_gave_fails():
    log = _ok_call()
    log.events.insert(2, Event("agent", "A large cheese is about twenty-one eighty-nine."))
    assert any("no tool gave" in f for f in lc.hard_checks(log, _spec(), _final()))


def test_a_refused_call_must_not_send_an_order():
    assert any("must not take one" in f for f in lc.hard_checks(_ok_call(), {"expect_order": False}, _final()))


def test_cost_uses_the_listed_prices():
    u = lc.Usage(input=1_000_000, output=1_000_000, cache_read=1_000_000, cache_write=1_000_000)
    assert u.cost("claude-haiku-5-5") == pytest.approx(0.735)


def test_a_wrong_phone_number_read_back_fails():
    log = _ok_call()
    log.events.insert(2, Event("agent", "I have eight three one, five five five, zero one four two. Is that right?"))
    spec = {**_spec(), "caller_id": "8315550152"}
    assert any("not the caller's" in f for f in lc.hard_checks(log, spec, _final()))
    log.events[2] = Event("agent", "I have eight three one, five five five, zero one five two. Is that right?")
    assert lc.hard_checks(log, spec, _final()) == []
    assert lc.spoken_phone_numbers("call 831-555-0152 or eight three one five five five oh one five two") == [
        "8315550152", "8315550152"]
    assert lc.spoken_phone_numbers("Ten wings and two larges") == []


def test_the_caller_must_answer_the_last_read_back_not_an_earlier_one():
    log = _ok_call()
    # after the yes the agent reads the total again and submits in the same turn
    log.events.insert(5, Event("agent", "So that's twenty-four oh two with tax, sending it now."))
    assert any("no caller reply" in f for f in lc.hard_checks(log, _spec(), _final()))


def test_a_phone_number_missing_its_first_digit_fails_and_a_trailing_count_does_not():
    spec = {**_spec(), "caller_id": "8315550142"}
    log = _ok_call()
    log.events.insert(2, Event("agent", "I have three one, five five five, zero one four two. Right?"))
    assert any("not the caller's" in f for f in lc.hard_checks(log, spec, _final()))
    log.events[2] = Event("agent", "eight three one, five five five, zero one four two, one large pizza")
    assert lc.hard_checks(log, spec, _final()) == []


def test_dollars_written_with_digits_are_amounts():
    assert lc.spoken_amounts("that is 43 dollars") == [4300]


def test_a_substitution_is_part_of_the_line():
    def line(replaces):
        return {"item_id": "pizza_bbq", "size_id": "large", "quantity": 1,
                "options": [{"option_id": "ham", "action": "SUBSTITUTE", "portion": "WHOLE", "replaces_option_id": replaces}]}
    assert lc.canonical_order([line("bacon")]) != lc.canonical_order([line("red_onion")])
