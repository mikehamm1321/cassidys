"""FakeHub: a stand-in for the Cassidy's POS hub, fed by recorded real answers.

Use it as an httpx transport::

    fake = FakeHub()
    client = HubClient("http://hub.test", "any-key", transport=httpx.MockTransport(fake))

How a request is answered, in this order:

1. Scripted answers queued by the test (``push`` / ``push_exception``) are used first,
   one per request, whatever the request is.
2. ``GET /integrations/ai/menu-schema`` (open route, no key): the menu fixture with its
   ETag, or 304 when ``If-None-Match`` carries that ETag.
3. Every other route needs ``X-Api-Key``: without it the ``auth_missing`` fixture is
   returned. If the fake was built with ``api_key=...`` and the header differs, the
   ``auth_invalid`` fixture is returned.
4. Otherwise a fixture from tests/fixtures/hub is looked up by method + path + JSON body
   (exact match; key order and spacing do not matter). For
   ``/integrations/ai-orders/<order id>/<action>`` an exact path match is tried first,
   then a match on the action (path suffix) and body alone, so any order id works.
   When several fixtures share one request, the one recorded with the same
   Idempotency-Key wins, else the first by file name.
5. Nothing matches: ``400 FAKE_NO_FIXTURE`` in the hub's error shape (not retried).

The fake keeps no order state: it replays recordings. Every request received is appended
to ``fake.requests`` (method, path without ``/v1``, lower-cased headers, parsed JSON).

Fixture file shape: ``{request: {method, path, idempotency_key?, body?}, status, headers,
body}``; paths are relative to ``/v1``.
"""
from __future__ import annotations

import json
import re
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "hub"
MENU_PATH = "/integrations/ai/menu-schema"
_ORDER_ACTION_RE = re.compile(r"^/integrations/ai-orders/[^/]+/(revise|cancel|transcript)$")
# Answered by the dedicated rules above, never by the generic body lookup.
_SPECIAL = {"auth_missing", "auth_invalid", "menu_schema", "menu_schema_304"}


@dataclass
class RecordedRequest:
    method: str
    path: str  # relative to /v1
    headers: dict[str, str]  # keys lower-cased
    json: Any  # parsed body, or None


def _norm(body: Any) -> str:
    return json.dumps(body, sort_keys=True, separators=(",", ":"))


class FakeHub:
    def __init__(self, fixture_dir: Path = FIXTURE_DIR, *, api_key: str | None = None) -> None:
        self.api_key = api_key
        self.requests: list[RecordedRequest] = []
        self.fixtures: dict[str, dict[str, Any]] = {
            p.stem: json.loads(p.read_text(encoding="utf-8")) for p in sorted(fixture_dir.glob("*.json"))
        }
        self.menu_etag: str = self.fixtures["menu_schema"]["headers"]["etag"]
        self._scripted: deque[httpx.Response | Exception] = deque()

    # ---- for tests ---------------------------------------------------------------------

    def fixture(self, name: str) -> dict[str, Any]:
        """The whole recording, e.g. ``fake.fixture("create_201")["request"]["body"]``."""
        return self.fixtures[name]

    def push(self, status: int, body: Any = None, headers: dict[str, str] | None = None) -> None:
        """Queue one answer. ``body``: dict/list -> JSON, str -> raw text, None -> empty."""
        if body is None:
            resp = httpx.Response(status, headers=headers)
        elif isinstance(body, str):
            resp = httpx.Response(status, text=body, headers=headers)
        else:
            resp = httpx.Response(status, json=body, headers=headers)
        self._scripted.append(resp)

    def push_fixture(self, name: str) -> None:
        """Queue a recorded answer by fixture name, whatever the next request is."""
        fx = self.fixtures[name]
        self.push(fx["status"], fx.get("body"), fx.get("headers") or None)

    def push_exception(self, exc: Exception) -> None:
        """Queue a transport failure, e.g. ``httpx.ConnectTimeout("t")``."""
        self._scripted.append(exc)

    # ---- transport handler -------------------------------------------------------------

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.startswith("/v1/"):
            path = path[3:]
        headers = {k.lower(): v for k, v in request.headers.items()}
        try:
            body = json.loads(request.content) if request.content else None
        except ValueError:
            body = None
        self.requests.append(RecordedRequest(request.method, path, headers, body))

        if self._scripted:
            scripted = self._scripted.popleft()
            if isinstance(scripted, Exception):
                raise scripted
            return scripted

        if request.method == "GET" and path == MENU_PATH:
            name = "menu_schema_304" if headers.get("if-none-match") == self.menu_etag else "menu_schema"
            return self._answer(name)
        if "x-api-key" not in headers:
            return self._answer("auth_missing")
        if self.api_key is not None and headers["x-api-key"] != self.api_key:
            return self._answer("auth_invalid")

        name = self._match(request.method, path, body, headers.get("idempotency-key"))
        if name is None:
            return httpx.Response(
                400,
                json={
                    "error": {
                        "code": "FAKE_NO_FIXTURE",
                        "message": f"FakeHub has no recorded answer for {request.method} {path} with this body",
                        "retryable": False,
                        "requestId": "fake-no-fixture",
                    }
                },
            )
        return self._answer(name)

    # ---- internals ---------------------------------------------------------------------

    def _answer(self, name: str) -> httpx.Response:
        fx = self.fixtures[name]
        if fx.get("body") is None:
            return httpx.Response(fx["status"], headers=fx.get("headers") or None)
        return httpx.Response(fx["status"], json=fx["body"], headers=fx.get("headers") or None)

    def _match(self, method: str, path: str, body: Any, idempotency_key: str | None) -> str | None:
        wanted = _norm(body)
        action = _ORDER_ACTION_RE.match(path)
        exact: list[str] = []
        by_action: list[str] = []
        for name, fx in self.fixtures.items():
            req = fx["request"]
            if name in _SPECIAL or req["method"] != method or _norm(req.get("body")) != wanted:
                continue
            if req["path"] == path:
                exact.append(name)
            elif action:
                other = _ORDER_ACTION_RE.match(req["path"])
                if other and other.group(1) == action.group(1):
                    by_action.append(name)
        candidates = exact or by_action
        for name in candidates:
            if self.fixtures[name]["request"].get("idempotency_key") == idempotency_key:
                return name
        return candidates[0] if candidates else None
