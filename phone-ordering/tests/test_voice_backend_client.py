"""The voice worker's client waits long enough for the one slow tool (sending the order)."""

import asyncio
from typing import Any

import httpx

from app.config import Settings
from app.voice.backend_client import SLOW_TOOL_TIMEOUT_SECONDS, BackendClient


class _Reply:
    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return {"ok": True}


def _timeouts_used(tool: str) -> list[Any]:
    client = BackendClient("http://backend.test", "t")
    seen: list[Any] = []

    async def post(path: str, **kwargs: Any) -> _Reply:
        seen.append(kwargs.get("timeout"))
        return _Reply()

    client._client.post = post  # type: ignore[method-assign]
    asyncio.run(client.call_tool("s1", tool, {}))
    return seen


def test_ordinary_tools_keep_the_short_default() -> None:
    assert _timeouts_used("add_item") == [None]


def test_sending_the_order_waits_for_the_real_answer() -> None:
    (used,) = _timeouts_used("submit_for_review")
    assert isinstance(used, httpx.Timeout)
    assert used.read == SLOW_TOOL_TIMEOUT_SECONDS["submit_for_review"]
    assert used.connect == 3.0


def test_the_wait_covers_the_hub_create_and_its_one_retry() -> None:
    # app/service.py builds the hub client with retries=1: two tries of the create timeout.
    create = Settings.model_fields["hub_create_timeout_seconds"].default
    assert SLOW_TOOL_TIMEOUT_SECONDS["submit_for_review"] >= 2 * create + 3


def test_the_caller_turn_travels_as_a_header_not_in_the_models_arguments() -> None:
    client = BackendClient("http://backend.invalid", "token-not-real")
    seen: list[tuple[Any, Any]] = []

    class _Reply:
        def raise_for_status(self) -> None:
            pass

        def json(self) -> dict[str, Any]:
            return {"ok": True}

    async def post(path: str, **kwargs: Any) -> _Reply:
        seen.append((kwargs.get("json"), kwargs.get("headers")))
        return _Reply()

    client._client.post = post  # type: ignore[method-assign]
    asyncio.run(client.call_tool("s1", "submit_for_review", {"replay_token": "t"}, caller_turn=3))
    asyncio.run(client.call_tool("s1", "add_item", {}))
    assert seen == [({"replay_token": "t"}, {"X-Caller-Turn": "3"}), ({}, None)]
