"""Scripted hub-mode calls (scenarios/hub), replayed from recorded answers of a development hub.

No hub and no key are needed: see scenarios/hub/README.md. A scenario marked `xfail` shows a known
backend fault: it must keep failing until the fault is fixed, then the mark is removed.
"""

from __future__ import annotations

import copy
import re
from pathlib import Path

import httpx
import pytest
import yaml

from app.agent import simulator
from app.agent.hub_replay import FaultTransport, ReplayTransport, load_recording, scrub
from app.agent.simulator import run_scenario

HUB_DIR = Path(__file__).resolve().parent.parent / "scenarios" / "hub"
RECORDINGS = HUB_DIR / "recordings"
FILES = sorted(HUB_DIR.glob("*.yaml"))
KEY_SHAPE = re.compile(r"cpk_[A-Za-z0-9_-]{12,}")
QUOTE = "/integrations/ai-orders/quote"


@pytest.fixture(autouse=True)
def replay_mode(monkeypatch):
    """Tests never record and never reach a hub, whatever the developer's shell has set."""
    for name in ("HUB_RECORD", "HUB_BASE_URL", "HUB_API_KEY"):
        monkeypatch.delenv(name, raising=False)


def test_there_are_at_least_thirty_hub_scenarios():
    assert len(FILES) >= 30


@pytest.mark.parametrize("path", FILES, ids=lambda p: p.stem)
def test_hub_scenario(path: Path) -> None:
    spec = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert spec.get("synthetic") is True, f"{path.name}: scenarios must be marked synthetic: true"
    assert spec.get("hub") is True, f"{path.name}: scenarios in scenarios/hub must set hub: true"
    assert re.fullmatch(r"83155501\d\d", spec.get("caller_number", "")), f"{path.name}: use an invented 831-555-01xx number"
    result = run_scenario(spec, source=path)
    if spec.get("xfail"):
        if result["passed"]:
            pytest.fail(f"{path.name}: marked xfail but it passes now; remove the mark")
        pytest.xfail(f"{spec['xfail']}: " + "; ".join(result["errors"][:2]))
    assert result["passed"], f"{path.name}: " + "; ".join(result["errors"])


def test_every_scenario_has_a_recording_and_no_recording_is_orphaned():
    scenarios = {p.stem for p in FILES}
    recorded = {p.stem for p in RECORDINGS.glob("*.json") if not p.name.startswith("_")}
    assert scenarios - recorded == set(), "record these scenarios (scenarios/hub/README.md)"
    assert recorded - scenarios == set(), "delete recordings that have no scenario"


def test_no_recording_or_scenario_holds_an_integration_key():
    for path in sorted(HUB_DIR.rglob("*")):
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            assert not KEY_SHAPE.search(text), f"{path.name} holds something shaped like a hub key"
            assert "x-api-key" not in text.lower(), f"{path.name} holds a request header"


def test_recordings_keep_only_the_allowed_fields():
    for path in sorted(RECORDINGS.glob("[0-9]*.json")):
        for ex in load_recording(path):
            assert set(ex) == {"method", "path", "body", "status", "headers", "response"}, path.name
            assert set(ex["headers"]) <= {"etag", "retry-after"}, path.name


def test_scrub_removes_anything_shaped_like_a_key():
    dirty = {"message": "bad key cpk_live_abcDEF123456-xyz", "list": ["cpk_abcdefghijklmnop"], "n": 1}
    assert not KEY_SHAPE.search(str(scrub(dirty)))


def _client(transport) -> httpx.Client:
    return httpx.Client(base_url="http://hub.replay/v1", transport=transport)


def _first_quote(path: Path) -> dict:
    return next(ex for ex in load_recording(path) if ex["method"] == "POST" and ex["path"].endswith("/quote"))


def test_replay_answers_a_recorded_request_and_flags_a_different_one():
    path = RECORDINGS / f"{FILES[0].stem}.json"
    recorded = _first_quote(path)
    replay = ReplayTransport(load_recording(path))
    with _client(replay) as http:
        changed = copy.deepcopy(recorded["body"])
        changed["cart"]["lines"][0]["variantId"] = "xlarge"
        wrong = http.post(QUOTE, json=changed)
        assert wrong.status_code == 599
        assert wrong.json()["error"]["code"] == "REPLAY_MISMATCH"
        assert len(replay.mismatches) == 1 and "variantId" in replay.mismatches[0]
        # A mismatch does not use the recording up: the right request is still answered.
        right = http.post(QUOTE, json=recorded["body"])
        assert right.status_code == recorded["status"] and right.json() == recorded["response"]
        # GETs are answered by path in any order; an unknown path is a mismatch.
        assert http.get("/integrations/ai-orders/status").status_code == 200
        assert http.get("/integrations/whoami").status_code == 599
        assert len(replay.mismatches) == 2


def test_replay_flags_requests_past_the_end_of_the_recording():
    replay = ReplayTransport([])
    with _client(replay) as http:
        assert http.post(QUOTE, json={}).status_code == 599
    assert "no more requests" in replay.mismatches[0]


def test_replay_ignores_the_call_id_and_order_ids():
    exchanges = [{"method": "POST", "path": "/integrations/ai-orders", "status": 201, "headers": {},
                  "body": {"externalOrderId": "call-aaa", "cart": {"lines": []}}, "response": {"orderId": "x"}},
                 {"method": "POST", "path": "/integrations/ai-orders/01a1e215-2f77-74e7-938b-a2f205b29536/cancel",
                  "status": 200, "headers": {}, "body": {"expectedRevision": 1, "reason": "r"}, "response": {}}]
    replay = ReplayTransport(exchanges)
    with _client(replay) as http:
        assert http.post("/integrations/ai-orders", json={"externalOrderId": "call-bbb", "cart": {"lines": []}}).status_code == 201
        other = "/integrations/ai-orders/99999999-2f77-74e7-938b-a2f205b29536/cancel"
        assert http.post(other, json={"expectedRevision": 1, "reason": "r"}).status_code == 200
    assert replay.mismatches == [] and replay.unused == 0


def test_a_stale_recording_fails_the_scenario_and_names_the_step():
    path = FILES[0]
    spec = yaml.safe_load(path.read_text(encoding="utf-8"))
    step = next(s for s in spec["steps"] if s.get("tool") == "add_item")
    step["args"]["size_id"] = "xlarge"  # the backend now asks the hub something the recording lacks
    result = run_scenario(spec, source=path)
    assert not result["passed"]
    n = spec["steps"].index(step) + 1
    assert any(e.startswith(f"step {n}: recording is stale") and "re-record with" in e for e in result["errors"])


def test_a_missing_recording_is_a_clear_failure(tmp_path):
    spec = yaml.safe_load(FILES[0].read_text(encoding="utf-8"))
    result = run_scenario(spec, source=tmp_path / "99_not_recorded.yaml")
    assert not result["passed"] and "no recording" in result["errors"][0] and "HUB_RECORD=1" in result["errors"][0]


def test_a_fault_covers_every_try_of_one_request_and_then_stops():
    path = RECORDINGS / f"{FILES[0].stem}.json"
    body = _first_quote(path)["body"]
    faults = FaultTransport(ReplayTransport(load_recording(path)))
    faults.arm("http_500")
    with _client(faults) as http:
        assert http.post(QUOTE, json=body).status_code == 500
        assert http.post(QUOTE, json=body).status_code == 500  # the client's retry
        faults.clear()
        assert http.post(QUOTE, json=body).status_code == 200
        faults.arm({"kind": "timeout", "at": "create"})
        with pytest.raises(httpx.ConnectTimeout):
            http.post("/integrations/ai-orders", json={"externalOrderId": "call-x"})
        faults.arm("closed")
        closed = http.get("/integrations/ai-orders/status").json()
        assert closed["acceptingOrders"] is False and closed["status"] == "CLOSED"
    assert faults.counts() == {"creates": 1, "created": 0, "quotes": 3, "status_checks": 1, "other_posts": 0}
    with pytest.raises(ValueError):
        faults.arm({"kind": "timeout", "at": "nowhere"})


def test_cli_counts_an_expected_failure_but_fails_when_it_passes(tmp_path, capsys, monkeypatch):
    results = iter([{"name": "a", "passed": True, "errors": [], "xfail": None},
                    {"name": "b", "passed": False, "errors": ["boom"], "xfail": "known fault"}])
    monkeypatch.setattr(simulator, "load_specs", lambda paths: [("a.yaml", {}), ("b.yaml", {})])
    monkeypatch.setattr(simulator, "run_scenario", lambda spec, verbose=False, source=None: next(results))
    assert simulator.main(["x"]) == 0
    assert "scenarios: 2/2 passed (1 expected failures)" in capsys.readouterr().out
    results = iter([{"name": "b", "passed": True, "errors": [], "xfail": "known fault"}])
    monkeypatch.setattr(simulator, "load_specs", lambda paths: [("b.yaml", {})])
    assert simulator.main(["x"]) == 1
    assert "scenarios: 0/1 passed" in capsys.readouterr().out
