"""Record and replay the Cassidy's POS hub for scripted hub-mode scenarios (scenarios/hub).

Three httpx transports, stacked by app/agent/simulator.py:

    HubClient -> FaultTransport -> RecordingTransport -> the real development hub   (HUB_RECORD=1)
    HubClient -> FaultTransport -> ReplayTransport(recording)                       (default, CI)

* RecordingTransport forwards to a real hub and keeps each exchange. It never keeps a request
  header (the integration key travels in one) and scrubs anything shaped like a key.
* ReplayTransport answers from a recording and flags any request the recording does not hold:
  that means the backend now asks the hub something else, so the recording is stale.
* FaultTransport makes the hub misbehave on purpose (no answer, 500, "still in progress",
  closed) without the real hub having to fail. A faulted write never reaches the hub, so it is
  not in the recording either; it is in `FaultTransport.log`, which scenarios assert on.

Paths are relative to /v1. Nothing here computes or changes a price.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
import time
from pathlib import Path
from typing import Any

import httpx

KEY_RE = re.compile(r"cpk_[A-Za-z0-9_-]+")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
KEPT_HEADERS = ("etag", "retry-after")
MENU_PATH = "/integrations/ai/menu-schema"
STATUS_PATH = "/integrations/ai-orders/status"
QUOTE_PATH = "/integrations/ai-orders/quote"
CREATE_PATH = "/integrations/ai-orders"
FAULTS = ("timeout", "http_500", "in_progress", "closed")
FAULT_TARGETS = ("any", "quote", "create")
CLOSED_MESSAGE = "We're closed right now, so we can't take phone orders."  # invented for the fault

# The hub allows 120 quotes and 20 creates a minute per key, all calls together. Recording many
# scenarios in a row stays under both by spacing the requests.
_MIN_GAP = {QUOTE_PATH: 0.55, CREATE_PATH: 3.2}
_last_sent: dict[str, float] = {}


def scrub(value: Any) -> Any:
    """Remove anything shaped like an integration key from recorded text."""
    if isinstance(value, str):
        return KEY_RE.sub("cpk_REDACTED", value) if "cpk_" in value else value
    if isinstance(value, dict):
        return {scrub(k): scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value


def _rel_path(request: httpx.Request) -> str:
    path = request.url.path
    return path[3:] if path.startswith("/v1/") else path


def _body(content: bytes) -> Any:
    if not content:
        return None
    try:
        return json.loads(content)
    except ValueError:
        return None


def _json_response(status: int, body: Any, headers: dict[str, str] | None = None) -> httpx.Response:
    if body is None:
        return httpx.Response(status, headers=headers or None)
    return httpx.Response(status, json=body, headers=headers or None)


# ------------------------------------------------------------------------------- recording
class RecordingTransport(httpx.BaseTransport):
    def __init__(self, base: httpx.BaseTransport, sink: list[dict], *, throttle: bool = True) -> None:
        self.base = base
        self.sink = sink
        self.throttle = throttle

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        path = _rel_path(request)
        gap = _MIN_GAP.get(path) if self.throttle and request.method == "POST" else None
        if gap:
            wait = _last_sent.get(path, 0.0) + gap - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            _last_sent[path] = time.monotonic()
        request.read()
        response = self.base.handle_request(request)
        content = response.read()
        response.close()
        headers = {k: response.headers[k] for k in KEPT_HEADERS if k in response.headers}
        self.sink.append(scrub({
            "method": request.method, "path": path, "body": _body(request.content),
            "status": response.status_code, "headers": headers, "response": _body(content),
        }))
        passed_on = {k: v for k, v in response.headers.items()
                     if k.lower() not in ("content-encoding", "content-length", "transfer-encoding")}
        return httpx.Response(response.status_code, headers=passed_on, content=content)

    def close(self) -> None:
        self.base.close()


# --------------------------------------------------------------------------------- replay
def normalise(method: str, path: str, body: Any) -> tuple[str, str, str]:
    """What must be equal between a request and its recording. The call id (externalOrderId) and
    uuid path segments (an order id) differ on every run, so both become placeholders."""
    parts = ["<uuid>" if UUID_RE.match(p) else p for p in path.split("/")]
    if isinstance(body, dict) and "externalOrderId" in body:
        body = {**body, "externalOrderId": "<external-order-id>"}
    return method.upper(), "/".join(parts), json.dumps(body, sort_keys=True, separators=(",", ":"))


def _first_difference(want: Any, got: Any, where: str = "body") -> str:
    if isinstance(want, dict) and isinstance(got, dict):
        for key in sorted(set(want) | set(got)):
            if key not in got:
                return f"{where}.{key} is missing"
            if key not in want:
                return f"{where}.{key} is new"
            if want[key] != got[key]:
                return _first_difference(want[key], got[key], f"{where}.{key}")
    if isinstance(want, list) and isinstance(got, list):
        if len(want) != len(got):
            return f"{where} has {len(got)} entries, the recording has {len(want)}"
        for n, (a, b) in enumerate(zip(want, got)):
            if a != b:
                return _first_difference(a, b, f"{where}.{n}")
    return f"{where}: recorded {json.dumps(want)[:80]}, now {json.dumps(got)[:80]}"


class ReplayTransport(httpx.BaseTransport):
    """GETs are answered by path, whatever the order (the client caches the menu and the runtime
    caches the status, so their timing is not part of the contract). POSTs must come in the
    recorded order with the recorded body."""

    def __init__(self, exchanges: list[dict]) -> None:
        self.gets: dict[str, dict] = {}
        self.posts: list[dict] = []
        for ex in exchanges:
            if ex["method"] == "GET":
                self.gets.setdefault(ex["path"], ex)
            else:
                self.posts.append(ex)
        self.next_post = 0
        self.mismatches: list[str] = []

    def _mismatch(self, why: str) -> httpx.Response:
        self.mismatches.append(why)
        return _json_response(599, {"error": {"code": "REPLAY_MISMATCH", "message": why, "retryable": False,
                                              "requestId": "replay"}})

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        request.read()
        method, path, body = request.method, _rel_path(request), _body(request.content)
        if method == "GET":
            ex = self.gets.get(path)
            if ex is None:
                return self._mismatch(f"GET {path} is not in the recording")
            return _json_response(ex["status"], ex.get("response"), ex.get("headers"))
        if self.next_post >= len(self.posts):
            return self._mismatch(f"{method} {path}: the recording has no more requests "
                                  f"(it holds {len(self.posts)})")
        ex = self.posts[self.next_post]
        want = normalise(ex["method"], ex["path"], ex.get("body"))
        got = normalise(method, path, body)
        if want != got:
            if want[:2] != got[:2]:
                why = f"expected {want[0]} {want[1]}, got {got[0]} {got[1]}"
            else:
                why = f"{method} {path}: {_first_difference(json.loads(want[2]), json.loads(got[2]))}"
            return self._mismatch(f"request {self.next_post + 1} differs from the recording: {why}")
        self.next_post += 1
        return _json_response(ex["status"], ex.get("response"), ex.get("headers"))

    @property
    def unused(self) -> int:
        return len(self.posts) - self.next_post


# --------------------------------------------------------------------------------- faults
class FaultTransport(httpx.BaseTransport):
    """Passes requests through, keeps a log of them, and injects one armed fault.

    A fault applies to every attempt of the next matching logical request (same method, path and
    body: the client retries once), and stops at the first different request or at `clear()`.
    `timeout`, `http_500` and `in_progress` hit the next POST (`at`: any, quote or create) and
    never reach the hub. `closed` hits the next status GET: the real answer is fetched and turned
    into "not taking orders".
    """

    def __init__(self, inner: httpx.BaseTransport) -> None:
        self.inner = inner
        self.log: list[dict] = []
        self._kind: str | None = None
        self._on = "any"
        self._bound: tuple[str, str, str] | None = None
        self.hits = 0

    def arm(self, fault: Any) -> None:
        # The target key is `at`, not `on`: YAML reads a bare `on` as the boolean true.
        kind, on = (fault.get("kind"), fault.get("at", "any")) if isinstance(fault, dict) else (fault, "any")
        if kind not in FAULTS or on not in FAULT_TARGETS:
            raise ValueError(f"hub_fault must be one of {FAULTS} (at: {FAULT_TARGETS}), got {fault!r}")
        self._kind, self._on, self._bound, self.hits = kind, on, None, 0

    def clear(self) -> None:
        self._kind, self._bound = None, None

    def _applies(self, method: str, path: str, signature: tuple[str, str, str]) -> bool:
        if self._kind is None:
            return False
        if self._bound is not None:
            if signature == self._bound:
                return True
            if method == "POST" or self._kind == "closed" and path == STATUS_PATH:
                self.clear()  # a different request: the fault is over
            return False
        if self._kind == "closed":
            hit = method == "GET" and path == STATUS_PATH
        else:
            hit = method == "POST" and (self._on == "any" or path == {"quote": QUOTE_PATH, "create": CREATE_PATH}[self._on])
        if hit:
            self._bound = signature
        return hit

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        request.read()
        method, path, body = request.method, _rel_path(request), _body(request.content)
        entry = {"method": method, "path": path, "fault": None, "status": None}
        self.log.append(entry)
        if self._applies(method, path, normalise(method, path, body)):
            self.hits += 1
            entry["fault"] = self._kind
            if self._kind == "timeout":
                raise httpx.ConnectTimeout("injected: the hub did not answer", request=request)
            if self._kind == "http_500":
                entry["status"] = 500
                return _json_response(500, {"error": {"code": "INTERNAL_ERROR", "message": "injected fault",
                                                      "retryable": True, "requestId": "fault"}})
            if self._kind == "in_progress":
                entry["status"] = 409
                return _json_response(409, {"error": {"code": "IDEMPOTENCY_IN_PROGRESS", "retryable": True,
                                                      "message": "injected: the first attempt is still running",
                                                      "requestId": "fault"}})
            real = self.inner.handle_request(request)
            answer = _body(real.read())
            if real.status_code != 200 or not isinstance(answer, dict):
                entry["status"] = real.status_code
                return _json_response(real.status_code, answer)
            entry["status"] = 200
            return _json_response(200, {**answer, "status": "CLOSED", "acceptingOrders": False,
                                        "message": CLOSED_MESSAGE})
        response = self.inner.handle_request(request)
        entry["status"] = response.status_code
        return response

    def counts(self) -> dict[str, int]:
        """What scenarios assert with `expect_hub`. `creates` and `quotes` count every attempt that
        left the backend (a retry counts again); `created` counts creates the hub answered 2xx."""
        posts = [e for e in self.log if e["method"] == "POST"]
        creates = [e for e in posts if e["path"] == CREATE_PATH]
        return {
            "creates": len(creates),
            "created": sum(1 for e in creates if e["status"] is not None and 200 <= e["status"] < 300),
            "quotes": sum(1 for e in posts if e["path"] == QUOTE_PATH),
            "status_checks": sum(1 for e in self.log if e["method"] == "GET" and e["path"] == STATUS_PATH),
            "other_posts": sum(1 for e in posts if e["path"] not in (CREATE_PATH, QUOTE_PATH)),
        }

    def close(self) -> None:
        self.inner.close()


# ------------------------------------------------------------------------- recording files
def save_recording(path: Path, exchanges: list[dict]) -> None:
    """Write one scenario's recording. The menu schema is large and the same for every scenario,
    so it is stored once beside the recordings (`_menu_<hash>.json`) and referred to by name."""
    path.parent.mkdir(parents=True, exist_ok=True)
    out = []
    for ex in exchanges:
        ex = copy.deepcopy(scrub(ex))
        if ex["method"] == "GET" and ex["path"] == MENU_PATH and ex["status"] == 200 and ex.get("response"):
            text = json.dumps(ex["response"], sort_keys=True, indent=1) + "\n"
            name = f"_menu_{hashlib.sha256(text.encode()).hexdigest()[:12]}.json"
            shared = path.parent / name
            if not shared.exists():
                shared.write_text(text, encoding="utf-8")
            ex["response"] = None
            ex["response_ref"] = name
        out.append(ex)
    path.write_text(json.dumps({"scenario": path.stem, "exchanges": out}, indent=1, sort_keys=True) + "\n",
                    encoding="utf-8")


def load_recording(path: Path) -> list[dict]:
    exchanges = json.loads(path.read_text(encoding="utf-8"))["exchanges"]
    for ex in exchanges:
        ref = ex.pop("response_ref", None)
        if ref:
            ex["response"] = _shared(str(path.parent / Path(ref).name))
    return exchanges


_SHARED: dict[str, Any] = {}


def _shared(file: str) -> Any:
    if file not in _SHARED:
        _SHARED[file] = json.loads(Path(file).read_text(encoding="utf-8"))
    return _SHARED[file]
