"""A bearer token with non-ASCII characters is refused with 401, never a 500 (review 2026-11-23).

hmac.compare_digest raises TypeError for a str with non-ASCII characters; tokens are compared as
UTF-8 bytes, still in constant time.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from tests.conftest import AGENT, HUB_KEY, STAFF, H, hub_runtime, make_settings

CRON = "cron-secret-0123456789"


@pytest.fixture
def app_client(tmp_path, fake):
    st = make_settings(tmp_path, cron_secret=CRON, hub_base_url="http://hub.test", hub_api_key=HUB_KEY)
    return TestClient(create_app(st, hub_runtime(st, fake)))


# Raw header bytes as a client sends them: UTF-8 (curl, browsers) and Latin-1.
NON_ASCII = [
    ("Bearer caf\u00e9-token-0123456789").encode("utf-8"),
    ("Bearer " + AGENT + "\u00e9").encode("utf-8"),
    ("Bearer " + STAFF[:-1] + "\u00e9").encode("latin-1"),
    ("Bearer " + CRON + "\u2603").encode("utf-8"),
    ("Bearer \u30c8\u30fc\u30af\u30f3").encode("utf-8"),
]


@pytest.mark.parametrize("header", NON_ASCII)
def test_a_non_ascii_token_is_401_on_agent_staff_and_cron_endpoints(app_client, header):
    auth = {"Authorization": header}
    assert app_client.post("/api/sessions", json={"channel": "simulator"}, headers=auth).status_code == 401
    assert app_client.get("/api/staff/orders", headers=auth).status_code == 401
    assert app_client.get("/api/cron/retention", headers=auth).status_code == 401


def test_the_right_tokens_still_work(app_client):
    assert app_client.post("/api/sessions", json={"channel": "simulator"}, headers=H(AGENT)).status_code == 200
    assert app_client.get("/api/staff/orders", headers=H(STAFF)).status_code == 200
    assert app_client.get("/api/cron/retention", headers=H(CRON)).status_code == 200
    assert app_client.get("/api/staff/orders", headers=H(AGENT)).status_code == 403  # roles unchanged
    assert app_client.get("/api/cron/retention", headers=H(STAFF)).status_code == 401
