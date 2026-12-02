"""Security and speed fixes from the code review (2026-11-05)."""
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from app.api.main import create_app
from app.db import models as m
from app.db.session import db
from app.service import Runtime
from tests.conftest import AGENT, HUB_KEY, STAFF, H, hub_runtime, make_settings
from tests.test_api import place_order


def test_public_health_reveals_nothing(client):
    assert client.get("/api/health").json() == {"ok": True}
    assert client.get("/api/staff/health", headers=H(STAFF)).json()["ai_mode"] == "test_only"


def test_api_docs_hidden_outside_development(tmp_path):
    s = make_settings(tmp_path, environment="staging")
    rt = Runtime(s)
    rt.create_schema()
    rt.bootstrap()
    c = TestClient(create_app(s, rt))
    assert c.get("/api/docs").status_code != 200 or "swagger" not in c.get("/api/docs").text.lower()
    assert c.get("/api/openapi.json").status_code == 404 or "openapi" not in c.get("/api/openapi.json").text


def test_rate_limit_counts_in_database(tmp_path, fake):
    s = make_settings(tmp_path, tool_rate_limit_per_minute=3, hub_base_url="http://hub.test", hub_api_key=HUB_KEY)
    rt = hub_runtime(s, fake)
    sid = rt.create_session("simulator", "")["session_id"]
    results = [rt.run_tool(sid, "get_order_status", {}) for _ in range(4)]
    assert [r.get("error") for r in results] == [None, None, None, "rate_limited"]
    other = hub_runtime(s, fake)  # a second server instance sees the same count
    assert other.run_tool(sid, "get_order_status", {})["error"] == "rate_limited"


def test_retention_erases_old_customer_details_only(client, fake):
    place_order(client, fake, phone="8315550177")
    o = client.get("/api/staff/orders", headers=H(STAFF)).json()[0]
    r = client.post(f"/api/staff/orders/{o['id']}/action", json={"action": "entered_in_pos", "version": o["version"]},
                    headers=H(STAFF)).json()
    place_order(client, fake, phone="8315550188")  # still open: must survive
    old = datetime.now(timezone.utc) - timedelta(days=400)
    with db() as s:
        s.execute(m.Order.__table__.update().where(m.Order.id == o["id"]).values(updated_at=old))
    assert client.get("/api/cron/retention").status_code == 401
    rt = client.app.state.runtime
    out = rt.purge_personal_data(180)
    assert out["orders_redacted"] == 1
    phones = {x["draft"]["customer"]["phone"] for x in client.get("/api/staff/orders", headers=H(STAFF)).json()}
    assert "8315550188" in phones and "8315550177" not in phones
    assert r["status"] == "entered_in_pos"


def test_retention_cron_needs_the_secret(tmp_path, fake):
    s = make_settings(tmp_path, cron_secret="cron-secret-0123456789", hub_base_url="http://hub.test", hub_api_key=HUB_KEY)
    c = TestClient(create_app(s, hub_runtime(s, fake)))
    assert c.get("/api/cron/retention", headers=H("wrong")).status_code == 401
    assert c.get("/api/cron/retention", headers=H(AGENT)).status_code == 401
    assert c.get("/api/cron/retention", headers=H("cron-secret-0123456789")).json()["ok"] is True


def test_metrics_shape_unchanged(client, fake):
    place_order(client, fake)
    mtr = client.get("/api/staff/metrics", headers=H(STAFF)).json()
    assert mtr["sessions_total"] >= 1 and mtr["orders_by_status"]["pending_review"] == 1
    assert {"active_calls", "transfer_rate", "avg_tool_latency_ms", "pending_review"} <= set(mtr)
    assert "bridge" not in mtr
