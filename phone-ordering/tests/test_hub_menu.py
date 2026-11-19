"""HubMenu: lookups and the menu card, built from the hub's real menu schema answer."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from app.hub.menu import HubMenu, normalize

SCHEMA = json.loads((Path(__file__).parent / "fixtures" / "hub" / "menu_schema.json").read_text())["body"]
CARD_BUDGET = 6000


@pytest.fixture(scope="module")
def menu() -> HubMenu:
    return HubMenu.from_schema(SCHEMA)


def ids(cands: list[dict]) -> list[str]:
    return [c["id"] for c in cands]


# ---- accessors ---------------------------------------------------------------
def test_version_status_rules(menu):
    assert menu.version_id == SCHEMA["menuVersionId"]
    assert menu.status == "placeholder"
    assert menu.rules == SCHEMA["rules"] and len(menu.rules) > 3


def test_item_size_option_accessors(menu):
    assert menu.item("pizza_combination")["name"] == "Combination"
    assert menu.item("nope") is None
    assert menu.size("pizza_cheese", "large")["priceCents"] == 2189
    assert menu.size("pizza_cheese", "regular") is None
    assert menu.size("nope", "large") is None
    assert menu.option("pizza_cheese", "pepperoni")["name"] == "Pepperoni"
    assert menu.option("pizza_cheese", "wings_no_sauce") is None
    assert menu.option("wings_10", "wings_no_sauce")["name"] == "No sauce"
    assert menu.choice_of("pizza_cheese", "pepperoni")["id"] == "toppings"
    assert menu.choice_of("sandwich_turkey", "ranch_dressing")["id"] == "sandwich_salad_dressing"
    assert menu.choice_of("salad", "ranch_dressing")["id"] == "salad_dressing"
    assert menu.choice_of("salad", "pepperoni") is None


def test_same_option_id_differs_per_item(menu):
    # Salami is removable on a Combination (it comes with it), not on a cheese pizza.
    assert "REMOVE" in menu.option("pizza_combination", "salami")["actions"]
    assert "REMOVE" not in menu.option("pizza_cheese", "salami")["actions"]


def test_names(menu):
    assert menu.name_of("pizza_all_meat") == "All Meat Combo"
    assert menu.name_of("unknown_thing") == "unknown_thing"
    assert menu.option_name("pizza_cheese", "garlic") == "Fresh Chopped Garlic"
    assert menu.option_name("pizza_cheese", "zzz") == "zzz"


def test_pizza_split_and_included(menu):
    assert menu.is_pizza("pizza_hawaiian") and not menu.is_pizza("wings_5") and not menu.is_pizza("nope")
    assert menu.splittable("pizza_cheese", "large") is True
    assert menu.splittable("pizza_cheese", "personal") is False
    assert menu.splittable("wings_5", "regular") is False
    assert menu.splittable("pizza_cheese", "nope") is False
    assert menu.included_option_ids("pizza_hawaiian") == ["ham", "pineapple"]
    assert menu.included_option_ids("pizza_cheese") == []
    assert menu.included_option_ids("nope") == []


def test_strawberry_is_large_only(menu):
    assert [s["id"] for s in menu.item("pizza_strawberry")["sizes"]] == ["large"]


# ---- normalising ----------------------------------------------------------------
def test_normalize_follows_the_hub_rule():
    assert normalize("  Jalapeño ") == "jalapeno"
    assert normalize("Pesto Lover's   Delight!") == "pesto lovers delight"
    assert normalize("Ham & Pineapple") == "ham and pineapple"
    assert normalize("Buffalo Wings, 10 pc") == "buffalo wings 10 pc"


# ---- find_candidates ---------------------------------------------------------
def test_item_by_exact_name(menu):
    c = menu.find_candidates("combination", kind="item")
    assert c[0]["id"] == "pizza_combination" and c[0]["score"] == 1.0
    assert c[0]["kind"] == "item" and c[0]["available"] is True
    assert c[0]["category"] == "Specialty Pizzas"
    assert {"id": "large", "name": "Large"} in c[0]["sizes"]
    assert all(set(s) == {"id", "name"} for s in c[0]["sizes"])


def test_joined_words_match(menu):
    c = menu.find_candidates("breadsticks")
    assert c[0]["id"] == "breadsticks" and c[0]["score"] >= 0.95
    assert menu.find_candidates("bread sticks")[0]["id"] == "breadsticks"
    assert menu.find_candidates("bread sticks")[0]["score"] == 1.0


def test_accents_and_case(menu):
    for q in ("Jalapeno", "jalapeño", "JALAPENOS"):
        c = menu.find_candidates(q, kind="option", item_id="pizza_cheese")
        assert c[0]["id"] == "jalapeno", q
        assert c[0]["score"] >= 0.95


def test_diet_coke(menu):
    c = menu.find_candidates("diet coke", kind="option", item_id="soda_2l")
    assert c[0]["id"] == "diet_coke" and c[0]["score"] == 1.0
    assert c[0]["choice_id"] == "two_liter_flavor" and c[0]["choice_name"] == "Flavor"
    assert c[0]["item_id"] == "soda_2l"
    # Plain coke is a weaker match, never ahead of the exact one.
    assert "coke" in ids(c) and c[1]["score"] < 1.0


def test_aliases_are_used(menu):
    schema = copy.deepcopy(SCHEMA)
    next(i for i in schema["items"] if i["id"] == "pizza_all_meat")["aliases"] = ["Meat Lover's"]
    for item in schema["items"]:
        for ch in item["choices"]:
            for o in ch["options"]:
                if o["id"] == "linguica":
                    o["aliases"] = ["Portuguese sausage"]
    m = HubMenu.from_schema(schema)
    c = m.find_candidates("meat lovers", kind="item")
    assert c[0]["id"] == "pizza_all_meat" and c[0]["score"] >= 0.95
    c = m.find_candidates("portuguese sausage", kind="option", item_id="pizza_cheese")
    assert c[0]["id"] == "linguica" and c[0]["score"] > c[1]["score"]


def test_combo_is_ambiguous(menu):
    c = menu.find_candidates("combo", kind="item")
    want = {"pizza_combination", "pizza_vegetarian_combo", "pizza_all_meat", "pizza_mexican_combo", "sandwich_combo"}
    assert set(ids(c)) == want
    scores = [x["score"] for x in c]
    assert max(scores) - min(scores) <= 0.1
    assert scores == sorted(scores, reverse=True)
    # Same answer when the kind is left open.
    assert set(ids(menu.find_candidates("combo"))) == want


def test_option_scoped_to_item(menu):
    assert menu.find_candidates("no sauce", kind="option", item_id="wings_10")[0]["id"] == "wings_no_sauce"
    assert menu.find_candidates("no sauce", kind="option", item_id="pizza_cheese")[0]["id"] == "no_sauce"
    for c in menu.find_candidates("no sauce", kind="option", item_id="wings_10"):
        assert c["item_id"] == "wings_10" and menu.option("wings_10", c["id"]) is not None


def test_option_without_item_is_deduped_and_reports_items(menu):
    c = menu.find_candidates("pepperoni", kind="option")
    assert ids(c).count("pepperoni") == 1
    top = c[0]
    assert top["id"] == "pepperoni" and "pizza_cheese" in top["item_ids"] and "sandwich_pizza" in top["item_ids"]
    both = menu.find_candidates("no sauce", kind="option")
    assert {"no_sauce", "wings_no_sauce"} <= set(ids(both)[:2])
    assert both[0]["score"] == both[1]["score"] == 1.0


def test_portions_use_this_repos_names(menu):
    c = menu.find_candidates("mushroom", kind="option", item_id="pizza_cheese")[0]
    assert c["portions"] == ["WHOLE", "HALF.1", "HALF.2", "THIRD.1", "THIRD.2", "THIRD.3",
                             "QUARTER.1", "QUARTER.2", "QUARTER.3", "QUARTER.4"]
    assert "EXTRA" in c["actions"]
    crust = menu.find_candidates("pan crust", kind="option", item_id="pizza_cheese")[0]
    assert crust["id"] == "crust_pan" and crust["portions"] == ["WHOLE"]
    assert not any("LEFT" in p or p.startswith(("T", "Q")) and "." not in p for p in c["portions"])


def test_sizes(menu):
    c = menu.find_candidates("extra large", kind="size", item_id="pizza_cheese")
    assert c[0] == {"kind": "size", "id": "xlarge", "name": "Extra Large", "score": 1.0,
                    "available": True, "item_id": "pizza_cheese"}
    assert menu.find_candidates("small", kind="size", item_id="pizza_strawberry") == []
    c = menu.find_candidates("large", kind="size")
    assert ids(c).count("large") == 1 and "garlic_twists" in c[0]["item_ids"]


def test_unknown_text(menu):
    assert menu.find_candidates("") == []
    assert menu.find_candidates("   !!! ") == []
    for q in ("sushi", "cheeseburger with fries", "xyzzy"):
        assert all(c["score"] < 0.8 for c in menu.find_candidates(q)), q
    assert menu.find_candidates("xyzzy") == []
    assert menu.find_candidates("pepperoni", kind="option", item_id="not_an_item") == []


def test_typo_is_a_low_score_suggestion(menu):
    c = menu.find_candidates("peperoni", kind="option", item_id="pizza_cheese")
    assert c[0]["id"] == "pepperoni" and 0.5 < c[0]["score"] < 0.95


def test_never_invents_ids(menu):
    real_items = {i["id"] for i in SCHEMA["items"]}
    for q in ("combo", "sauce", "cheese", "large", "no", "pizza", "regular", "ham"):
        for c in menu.find_candidates(q, limit=50):
            if c["kind"] == "item":
                assert c["id"] in real_items
            elif c["kind"] == "option":
                owners = [c["item_id"]] if "item_id" in c else c["item_ids"]
                assert owners and all(menu.option(i, c["id"]) for i in owners)
            else:
                owners = [c["item_id"]] if "item_id" in c else c["item_ids"]
                assert owners and all(menu.size(i, c["id"]) for i in owners)


def test_limit_and_sorting(menu):
    c = menu.find_candidates("pizza", limit=3)
    assert len(c) == 3
    c = menu.find_candidates("sandwich", kind="item", limit=10)
    keys = [(-x["score"], x["name"]) for x in c]
    assert keys == sorted(keys) and len(c) == 6
    assert all(isinstance(x["score"], float) and round(x["score"], 2) == x["score"] and 0 < x["score"] <= 1 for x in c)


def test_out_item_and_option_are_returned_as_unavailable(menu):
    schema = copy.deepcopy(SCHEMA)
    next(i for i in schema["items"] if i["id"] == "breadsticks")["available"] = False
    for item in schema["items"]:
        for ch in item["choices"]:
            for o in ch["options"]:
                if o["id"] == "anchovies":
                    o["available"] = False
    m = HubMenu.from_schema(schema)
    c = m.find_candidates("breadsticks", kind="item")[0]
    assert c["id"] == "breadsticks" and c["available"] is False and c["note"] == "out right now"
    o = m.find_candidates("anchovies", kind="option", item_id="pizza_cheese")[0]
    assert o["id"] == "anchovies" and o["available"] is False and o["note"] == "out right now"
    assert "note" not in m.find_candidates("salad", kind="item")[0]
    # The original schema is not changed by building a menu from a copy.
    assert menu.item("breadsticks")["available"] is True
    line = next(ln for ln in m.build_menu_card().splitlines() if " breadsticks" in ln)
    assert "(out right now)" in line
    vo = m.valid_options("pizza_cheese")
    tops = next(ch for ch in vo["choices"] if ch["id"] == "toppings")["options"]
    assert next(x for x in tops if x["id"] == "anchovies")["available"] is False


# ---- valid_options -------------------------------------------------------------
def choice(vo: dict, choice_id: str) -> dict:
    return next(c for c in vo["choices"] if c["id"] == choice_id)


def test_valid_options_cheese_pizza(menu):
    vo = menu.valid_options("pizza_cheese")
    assert vo["item"] == {"id": "pizza_cheese", "name": "Cheese Pizza", "category": "Build Your Own Pizza",
                          "kind": "PIZZA", "available": True}
    assert {"id": "personal", "name": "Personal", "splittable": False} in vo["sizes"]
    assert len(vo["sizes"]) == 5
    assert [c["id"] for c in vo["choices"]] == ["crust", "sauce", "cheese", "toppings"]
    crust = choice(vo, "crust")
    assert crust["required"] is False and crust["defaults"] == ["Regular crust"] and crust["max"] == 1
    assert choice(vo, "sauce")["required"] is False and choice(vo, "sauce")["min"] == 0
    tops = choice(vo, "toppings")
    assert tops["max"] is None and len(tops["options"]) == 23
    assert set(tops["options"][0]) >= {"id", "name", "actions", "available"}
    assert vo["comes_with"] == []
    assert "Personal" in vo["splits_allowed"] and "halves" in vo["splits_allowed"]
    assert "price" not in json.dumps(vo).lower() and "cents" not in json.dumps(vo).lower()


def test_valid_options_filters_by_size(menu):
    def top_ids(size):
        return [o["id"] for o in choice(menu.valid_options("pizza_cheese", size), "toppings")["options"]]
    assert "strawberries" in top_ids("large") and "cream_cheese" in top_ids("large")
    assert "strawberries" not in top_ids("medium") and "pepperoni" in top_ids("medium")
    assert menu.valid_options("pizza_cheese", "personal")["splits_allowed"] == "none: whole pizza only"
    assert menu.valid_options("pizza_cheese", "large")["splits_allowed"] == \
        "halves, thirds or quarters (one style per pizza)"


def test_valid_options_specialty(menu):
    vo = menu.valid_options("pizza_pesto_chicken", "large")
    assert vo["comes_with"] == ["Pesto sauce", "Chicken", "Tomatoes", "Red Onion", "Fresh Chopped Garlic"]
    bacon = choice(vo, "pesto_chicken_bacon")
    assert bacon["required"] is True and [o["id"] for o in bacon["options"]] == ["pc_bacon", "pc_no_bacon"]
    assert "REMOVE" in next(o for o in choice(vo, "toppings")["options"] if o["id"] == "chicken")["actions"]


def test_valid_options_turkey_sandwich(menu):
    vo = menu.valid_options("sandwich_turkey")
    assert "comes_with" not in vo and "splits_allowed" not in vo
    assert choice(vo, "sandwich_cheese")["required"] is True
    assert choice(vo, "sandwich_side")["required"] is True
    dressing = choice(vo, "sandwich_salad_dressing")
    assert dressing["only_with"] == ["Side green salad"] and dressing["required"] is True
    assert "only_with" not in choice(vo, "sandwich_side")
    comes = choice(vo, "sandwich_comes_with")
    assert comes["required"] is False and comes["defaults"] == ["Lettuce", "Tomato", "Mayo", "Mustard"]
    assert all("REMOVE" in o["actions"] for o in comes["options"])
    assert choice(vo, "sandwich_extras")["required"] is False


def test_valid_options_soda_and_wings(menu):
    vo = menu.valid_options("soda_2l", "regular")
    flavor = choice(vo, "two_liter_flavor")
    assert flavor["required"] is True and flavor["min"] == 1 and flavor["max"] == 1 and flavor["defaults"] == []
    assert [o["id"] for o in flavor["options"]] == ["coke", "diet_coke", "sprite", "root_beer", "orange"]
    wings = menu.valid_options("wings_10")
    style = choice(wings, "wing_style")
    assert style["required"] is False and style["defaults"] == ["Regular (sauced)"]
    assert [o["id"] for o in style["options"]] == ["wings_regular", "wings_no_sauce", "wings_sauce_on_side"]
    assert wings["sizes"] == [{"id": "regular", "name": "Regular", "splittable": False}]


def test_valid_options_unknown_ids_raise(menu):
    with pytest.raises(KeyError):
        menu.valid_options("pizza_nope")
    with pytest.raises(KeyError):
        menu.valid_options("pizza_strawberry", "small")


def test_valid_options_stays_compact(menu):
    assert len(json.dumps(menu.valid_options("pizza_cheese", "large"))) < 5200


# ---- menu card -------------------------------------------------------------------
def test_card_has_every_item_size_and_price(menu):
    card = menu.build_menu_card()
    for item in SCHEMA["items"]:
        assert item["id"] in card, item["id"]
        assert item["name"] in card, item["name"]
        for s in item["sizes"]:
            assert f"{s['name']} {s['id']}" in card or s["id"] == "regular", (item["id"], s["id"])
            assert f"${s['priceCents'] / 100:.2f}" in card, (item["id"], s["id"])
    assert "$21.89" in card and "2189" not in card
    assert card.count("\n## ") >= 6
    for cat in {i["category"] for i in SCHEMA["items"]}:
        assert f"## {cat}" in card


def test_card_describes_choices_once(menu):
    card = menu.build_menu_card()
    for oid in ("crust_pan", "pesto_sauce", "extra_cheese", "pepperoni", "strawberries", "wings_sauce_on_side",
                "thousand_island", "sw_swiss", "side_salad", "sw_mustard", "root_beer", "pc_no_bacon",
                "bread_add_cheese"):
        assert oid in card, oid
    assert card.count("artichoke_hearts") == 1          # the topping list appears once
    assert card.count("crust_pan") == 1
    assert "$3.10" in card and "$0.95" in card          # per-size add-on prices
    assert "salami, pepperoni, mushroom" in card.lower()  # Combination: what it comes with
    assert "required" in card
    assert "Side green salad" in card
    low = card.lower()
    assert "never" in low and "aloud" in low
    assert "large only" in low
    assert "halves" in low and "personal" in low


def test_card_placeholder_line_and_budget(menu):
    card = menu.build_menu_card()
    assert "placeholder" in card.lower() and "estimate" in card.lower() and "promise" in card.lower()
    assert len(card) < CARD_BUDGET, len(card)
    schema = copy.deepcopy(SCHEMA)
    schema["menuStatus"] = "verified"
    verified = HubMenu.from_schema(schema)
    assert verified.status == "verified"
    assert "placeholder" not in verified.build_menu_card().lower()


def test_card_marks_out_items(menu):
    schema = copy.deepcopy(SCHEMA)
    next(i for i in schema["items"] if i["id"] == "pizza_bbq")["available"] = False
    card = HubMenu.from_schema(schema).build_menu_card()
    line = next(ln for ln in card.splitlines() if "pizza_bbq" in ln)
    assert "(out right now)" in line
    assert "(out right now)" not in menu.build_menu_card()
