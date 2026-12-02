from __future__ import annotations

from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.main import create_app
from app.config import Settings
from app.service import Runtime
from tests.hub_fake import FakeHub

AGENT, STAFF, STAFF2, ADMIN = "agent-token-0123456789", "staff-token-0123456789", "staff2-token-0123456789", "admin-token-0123456789"
HUB_KEY = "cpk_conftest_key_for_the_fake_hub"


def make_settings(tmp_path: Path, **over) -> Settings:
    base = dict(
        environment="development",
        database_url=f"sqlite:///{tmp_path / 'test.db'}",
        agent_api_tokens=f"voice:{AGENT}",
        staff_api_tokens=f"maria:{STAFF},joe:{STAFF2}",
        admin_api_tokens=f"owner:{ADMIN}",
        _env_file=None,
    )
    base.update(over)
    return Settings(**base)


def hub_runtime(settings: Settings, fake: FakeHub) -> Runtime:
    """A runtime whose hub is the fake hub (tests/hub_fake.py), with no waiting between retries."""
    rt = Runtime(settings, hub_transport=httpx.MockTransport(fake))
    rt.hub.client._sleep = lambda _s: None
    rt.create_schema()
    rt.bootstrap()
    return rt


@pytest.fixture
def settings(tmp_path):
    return make_settings(tmp_path, hub_base_url="http://hub.test", hub_api_key=HUB_KEY)


@pytest.fixture
def fake():
    return FakeHub()


@pytest.fixture
def runtime(settings, fake):
    return hub_runtime(settings, fake)


@pytest.fixture
def client(settings, runtime):
    return TestClient(create_app(settings, runtime))


def H(token):  # noqa: N802
    return {"Authorization": f"Bearer {token}"}
