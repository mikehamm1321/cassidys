"""Async HTTP client for the Cassidy's backend (session, tools, events, end).

Security: the bearer token is never logged; caller numbers are masked in logs.
"""
from __future__ import annotations

import json
import logging
from typing import Any

import httpx

logger = logging.getLogger("cassidys.voice.backend")


def mask_number(number: str | None) -> str:
    """Mask all but the last 4 characters of a phone number for logs."""
    if not number:
        return "unknown"
    return "*" * max(len(number) - 4, 0) + number[-4:]


class BackendError(Exception):
    """Backend unreachable or returned a non-2xx / malformed response."""


# Sending the order is the one slow tool: through the POS relay the shop's system is given up to
# 10 s to take the order, and one retry (app/config.py hub_create_timeout_seconds). The default
# 8 s would give up while the order may still be placed, so this tool waits for the real answer
# (the backend's longest submit is about 26 s: tests/test_hub_mode.py keeps it inside this wait).
SLOW_TOOL_TIMEOUT_SECONDS: dict[str, float] = {"submit_for_review": 30.0}
CALLER_TURN_HEADER = "X-Caller-Turn"


class BackendClient:
    def __init__(self, base_url: str, token: str, *, timeout: float = 8.0) -> None:
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {token}"},
            timeout=httpx.Timeout(timeout, connect=3.0),
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _post(self, path: str, body: dict[str, Any], *, timeout: float | None = None,
                    headers: dict[str, str] | None = None) -> dict[str, Any]:
        try:
            extra: dict[str, Any] = {"headers": headers} if headers else {}
            if timeout is None:
                resp = await self._client.post(path, json=body, **extra)
            else:
                resp = await self._client.post(path, json=body, timeout=httpx.Timeout(timeout, connect=3.0),
                                               **extra)
            resp.raise_for_status()
            data = resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            # Log the path and exception type only (no headers, no bodies).
            logger.warning("backend POST %s failed: %s", path, type(exc).__name__)
            raise BackendError(f"{path}: {type(exc).__name__}") from exc
        if not isinstance(data, dict):
            raise BackendError(f"{path}: response is not a JSON object")
        return data

    async def create_session(self, caller_number: str | None, channel: str = "phone") -> dict[str, Any]:
        body: dict[str, Any] = {"channel": channel}
        if caller_number:
            body["caller_number"] = caller_number
        return await self._post("/api/sessions", body)

    async def call_tool(self, session_id: str, name: str, arguments: dict[str, Any],
                        caller_turn: int | None = None) -> dict[str, Any]:
        """caller_turn: how many times the caller has spoken so far. Sent as a header, apart from the
        model's arguments, so the model cannot write it."""
        return await self._post(
            f"/api/sessions/{session_id}/tools/{name}", arguments, timeout=SLOW_TOOL_TIMEOUT_SECONDS.get(name),
            headers=None if caller_turn is None else {CALLER_TURN_HEADER: str(caller_turn)},
        )

    async def post_event(self, session_id: str, event: dict[str, Any]) -> None:
        try:
            await self._post(f"/api/sessions/{session_id}/events", event)
        except BackendError:
            pass  # best effort; already logged

    async def end_session(self, session_id: str) -> None:
        try:
            await self._post(f"/api/sessions/{session_id}/end", {})
        except BackendError:
            pass


def to_llm_string(data: dict[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False)
