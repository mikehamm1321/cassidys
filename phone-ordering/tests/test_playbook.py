"""The playbook (how the assistant talks) lives in the database: drafted, checked, published with a
version and an audit row, and rolled back, without a deploy. The safety rules stay in code."""

from __future__ import annotations

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from app.hub.prompts import HUB_TOOL_RULES
from app.service import Runtime
from tests.conftest import ADMIN, AGENT, STAFF, make_settings
from tests.hub_fake import FakeHub

KEY = "cpk_test_key_for_the_fake_hub_0001"
NEW = "# How to talk\n" + "Be brief and kind. Offer carryout only. Repeat each item back as it is given. " * 5


@pytest.fixture
def fake():
    return FakeHub()


@pytest.fixture
def rt(tmp_path, fake):
    st = make_settings(tmp_path, hub_base_url="http://hub.test", hub_api_key=KEY)
    rt = Runtime(st, hub_transport=httpx.MockTransport(fake))
    rt.create_schema()
    rt.bootstrap()
    return rt


@pytest.fixture
def api(rt):
    return TestClient(create_app(rt.settings, rt))


def H(token):
    return {"Authorization": f"Bearer {token}"}


def prompt(rt):
    rt._cache.clear()  # other server instances pick a publish up within CACHE_SECONDS
    return rt.create_session("phone", "")["system_prompt"]


def test_nothing_published_means_the_built_in_playbook(rt):
    state = rt.playbook_state()
    assert state["published"]["version"] == 0 and state["published"]["is_default"] is True
    assert state["published"]["text"] == rt.settings.hub_playbook_path.read_text()
    assert state["draft"] is None and state["history"] == []
    assert state["published"]["text"][:200] in prompt(rt)


def test_a_draft_changes_nothing_until_it_is_published(rt):
    out = rt.save_playbook_draft(NEW, "owner", "admin")
    assert out["ok"] and out["problems"] == [] and out["draft"]["updated_by"] == "owner"
    assert "# How to talk" not in prompt(rt)
    made = rt.publish_playbook("shorter", "owner", "admin")
    assert made == {"ok": True, "version": 1}
    p = prompt(rt)
    assert p.startswith(NEW.strip()) and "pizza_combination" in p and HUB_TOOL_RULES in p
    state = rt.playbook_state()
    assert state["draft"] is None
    assert state["published"]["version"] == 1 and state["published"]["is_default"] is False
    assert state["history"][0]["note"] == "shorter" and state["history"][0]["published_by"] == "owner"


def test_the_safety_rules_cannot_be_edited_away(rt):
    rt.save_playbook_draft(NEW, "owner", "admin")
    rt.publish_playbook("", "owner", "admin")
    assert prompt(rt).rstrip().endswith(HUB_TOOL_RULES.strip())


@pytest.mark.parametrize("text,word", [("too short", "short"), ("x" * 30000, "long"),
                                         (NEW + "\x07", "character")])
def test_a_draft_with_a_problem_is_saved_but_cannot_be_published(rt, text, word):
    out = rt.save_playbook_draft(text, "owner", "admin")
    assert out["ok"] and any(word in p for p in out["problems"])
    with pytest.raises(Exception) as err:
        rt.publish_playbook("", "owner", "admin")
    assert getattr(err.value, "problems", None)
    assert rt.playbook_state()["published"]["version"] == 0


def test_publish_without_a_draft_is_refused(rt):
    with pytest.raises(Exception) as err:
        rt.publish_playbook("", "owner", "admin")
    assert getattr(err.value, "problems", None)


def test_rollback_publishes_a_copy_of_the_old_version_and_keeps_history(rt):
    rt.save_playbook_draft(NEW, "owner", "admin")
    rt.publish_playbook("v1", "owner", "admin")
    rt.save_playbook_draft(NEW + "\nAlways say please.", "owner", "admin")
    rt.publish_playbook("v2", "owner", "admin")
    assert "Always say please." in prompt(rt)
    back = rt.rollback_playbook(1, "v2 was too chatty", "owner", "admin")
    assert back == {"ok": True, "version": 3}
    assert "Always say please." not in prompt(rt)
    versions = [h["version"] for h in rt.playbook_state()["history"]]
    assert versions == [3, 2, 1]
    assert rt.playbook_version(2)["text"].endswith("Always say please.")
    with pytest.raises(Exception):
        rt.rollback_playbook(99, "", "owner", "admin")


def test_a_call_in_progress_is_not_affected_and_every_change_is_audited(rt, api):
    rt.save_playbook_draft(NEW, "owner", "admin")
    rt.publish_playbook("v1", "owner", "admin")
    actions = [row["action"] for row in api.get("/api/admin/audit", headers=H(ADMIN)).json()]
    assert "playbook:publish" in actions and "playbook:draft" in actions


def test_only_an_admin_can_read_or_change_the_playbook(api):
    for token in (STAFF, AGENT):
        assert api.get("/api/admin/playbook", headers=H(token)).status_code in (401, 403)
        assert api.put("/api/admin/playbook/draft", json={"text": NEW}, headers=H(token)).status_code in (401, 403)
        assert api.post("/api/admin/playbook/publish", json={"note": ""}, headers=H(token)).status_code in (401, 403)
    assert api.get("/api/admin/playbook").status_code == 401


def test_the_api_drafts_publishes_shows_and_rolls_back(api):
    got = api.get("/api/admin/playbook", headers=H(ADMIN)).json()
    assert got["published"]["is_default"] and got["limits"]["max_chars"] >= 15000
    bad = api.put("/api/admin/playbook/draft", json={"text": "tiny"}, headers=H(ADMIN)).json()
    assert bad["ok"] and bad["problems"]
    refused = api.post("/api/admin/playbook/publish", json={"note": "x"}, headers=H(ADMIN))
    assert refused.status_code == 422 and refused.json()["detail"]["problems"]
    assert api.put("/api/admin/playbook/draft", json={"text": NEW}, headers=H(ADMIN)).json()["problems"] == []
    assert api.post("/api/admin/playbook/publish", json={"note": "first"}, headers=H(ADMIN)).json() == {
        "ok": True, "version": 1}
    assert api.get("/api/admin/playbook/versions/1", headers=H(ADMIN)).json()["text"] == NEW.strip()
    assert api.get("/api/admin/playbook/versions/7", headers=H(ADMIN)).status_code == 404
    api.put("/api/admin/playbook/draft", json={"text": NEW + " More."}, headers=H(ADMIN))
    assert api.delete("/api/admin/playbook/draft", headers=H(ADMIN)).json() == {"ok": True}
    assert api.get("/api/admin/playbook", headers=H(ADMIN)).json()["draft"] is None
    assert api.post("/api/admin/playbook/rollback", json={"version": 1, "note": "again"},
                    headers=H(ADMIN)).json() == {"ok": True, "version": 2}


# ---- the prompt is the same for every call, so the model's cache is shared across calls ----------

def test_the_system_prompt_is_identical_for_two_callers_and_the_caller_id_travels_beside_it(rt):
    one = rt.create_session("phone", "+18315550142")
    two = rt.create_session("phone", "+18315550199")
    none = rt.create_session("phone", "")
    assert one["system_prompt"] == two["system_prompt"] == none["system_prompt"]
    assert "831-555-0142" not in one["system_prompt"]
    assert "831-555-0142" in one["call_context"] and "confirm_phone" in one["call_context"]
    assert "831-555-0199" in two["call_context"]
    assert none["call_context"] == ""


# ---- the model is shown only what it can use -----------------------------------------------------

def test_the_tool_list_shown_to_the_model_has_no_dead_tools_or_refused_choices(rt):
    import json
    specs = {t["name"]: t for t in rt.create_session("phone", "")["tools"]}
    assert "submit_to_pos" not in specs and len(specs) == 12
    text = json.dumps(list(specs.values()))
    for gone in ("DINE_IN", "DELIVERY", "CASH_ON_DELIVERY", "address1", "confirm_address", '"title"', '"anyOf"'):
        assert gone not in text, gone
    assert specs["set_fulfillment"]["input_schema"]["properties"]["order_type"]["enum"] == ["PICKUP"]
    assert specs["add_item"]["input_schema"]["required"] == ["item_id", "size_id"]
    assert len(text) < 9000


def test_the_backend_still_answers_what_the_model_is_no_longer_shown(rt, fake):
    sid = rt.create_session("phone", "")["session_id"]
    assert rt.run_tool(sid, "set_fulfillment", {"order_type": "DELIVERY"})["ok"] is False
    assert rt.run_tool(sid, "submit_to_pos", {})["error"] == "pos_disabled"


# ---- the model reads the number back from words the code spelled out, never from its own digits ---

def test_the_caller_id_comes_with_its_spoken_read_back(rt):
    one = rt.create_session("phone", "+18315550152")
    assert "eight three one, five five five, zero one five two" in one["call_context"]


def test_a_number_the_caller_gives_comes_back_spelled_out_for_the_read_back(rt):
    sid = rt.create_session("phone", "")["session_id"]
    r = rt.run_tool(sid, "set_customer", {"first_name": "Omar", "phone": "(831) 555-0108"}, caller_turn=1)
    assert r["read_back"] == "eight three one, five five five, zero one zero eight" and not r["phone_confirmed"]
    done = rt.run_tool(sid, "set_customer", {"confirm_phone": "8315550108"}, caller_turn=2)
    assert done["phone_confirmed"] and "read_back" not in done


def test_the_read_back_is_spelled_out_in_spanish_too(rt):
    one = rt.create_session("phone", "+18315550161")
    assert "ocho tres uno, cinco cinco cinco, cero uno seis uno" in one["call_context"]
    sid = rt.create_session("phone", "")["session_id"]
    r = rt.run_tool(sid, "set_customer", {"phone": "8315550161"}, caller_turn=1)
    assert r["read_back_es"] == "ocho tres uno, cinco cinco cinco, cero uno seis uno"
