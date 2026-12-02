"""Typed HTTP client for the Cassidy's POS hub (docs/POS_INTEGRATION.md §4).

Synchronous on purpose: the backend's service layer is synchronous.

Rules this file keeps:
- The integration key travels only in the ``X-Api-Key`` header. It is never logged and
  never placed in an exception. Request bodies and the caller's phone/name are never
  logged either. A log line carries: method, path, status, error code, hub requestId.
- No money is computed here. Totals come from the hub's quote, as-is.
- A write (create/revise/cancel) is only ever retried with the SAME ``Idempotency-Key``;
  that is what makes the retry safe.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from typing import Any, Callable

import httpx

logger = logging.getLogger("cassidys.hub.client")

API_PREFIX = "/v1"
MENU_PATH = "/integrations/ai/menu-schema"
EXTERNAL_ORDER_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")
_ORDER_ID_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
_IDEMPOTENCY_KEY_RE = re.compile(r"^[\x21-\x7e]{1,200}$")
CANCEL_REASON_MAX = 184
RETRY_BACKOFF_SECONDS = (0.2, 0.5)  # two quick retries; a caller is on the phone
MAX_RETRY_AFTER_SECONDS = 2.0


class HubError(Exception):
    """The hub refused the request. ``code`` is the hub's error code."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str = "",
        retryable: bool = False,
        details: dict[str, Any] | None = None,
        request_id: str | None = None,
    ) -> None:
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.details = details or {}
        self.request_id = request_id
        head = " ".join(part for part in (str(status) if status else "", code) if part)
        text = f"{head}: {message}" if head else message
        if request_id:
            text += f" (requestId={request_id})"
        super().__init__(text)


class HubUnavailable(HubError):
    """Store offline: no connection, timeout, 5xx after retries, or a non-JSON answer."""


class HubNotPriceable(HubError):
    """422 ORDER_NOT_PRICEABLE on create/revise: the cart needs a fix; nothing was stored."""

    @property
    def errors(self) -> list[dict[str, Any]]:
        return list(self.details.get("errors") or [])

    @property
    def clarifications(self) -> list[dict[str, Any]]:
        return list(self.details.get("clarifications") or [])


class HubRateLimited(HubError):
    """429. ``retry_after`` is the hub's Retry-After in seconds (None if absent)."""

    def __init__(self, message: str, *, retry_after: float | None = None, **kwargs: Any) -> None:
        super().__init__(message, **kwargs)
        self.retry_after = retry_after


def _parse_retry_after(value: str | None) -> float | None:
    try:
        seconds = float(value) if value is not None else None
    except ValueError:
        return None
    return seconds if seconds is not None and seconds >= 0 else None


class HubClient:
    """``base_url`` is the hub origin (``http://hub:3000``); ``/v1`` is added if missing."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        *,
        timeout: float = 4.0,
        create_timeout: float | None = None,
        transport: httpx.BaseTransport | None = None,
        menu_ttl_seconds: float = 30.0,
        retries: int = len(RETRY_BACKOFF_SECONDS),
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        base = base_url.rstrip("/")
        if not base.endswith(API_PREFIX):
            base += API_PREFIX
        self._http = httpx.Client(
            base_url=base,
            headers={"X-Api-Key": api_key, "Accept": "application/json"},
            timeout=httpx.Timeout(timeout, connect=min(timeout, 2.0)),
            transport=transport,
        )
        self._retries = max(0, retries)  # extra attempts after a connect error, timeout or 5xx
        # Through the ordering service a create waits for the shop's hub to take the order (up to
        # 8 s there), so it gets a longer limit than the quick calls. None: the same as the rest.
        self._create_timeout = (
            None if create_timeout is None else httpx.Timeout(create_timeout, connect=min(create_timeout, 2.0))
        )
        self._sleep = sleep
        self._clock = clock
        self._menu_ttl = menu_ttl_seconds
        self._menu_lock = threading.Lock()
        self._menu: dict[str, Any] | None = None
        self._menu_etag: str | None = None
        self._menu_checked_at: float | None = None

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "HubClient":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    # ---- reads -------------------------------------------------------------------------

    def whoami(self) -> dict[str, Any]:
        """The key's name, scope and prefix. Use as the startup check."""
        return self._json("GET", "/integrations/whoami")

    def status(self) -> dict[str, Any]:
        """Is the shop taking phone orders now (status, acceptingOrders, message...)."""
        return self._json("GET", "/integrations/ai-orders/status")

    @property
    def menu_etag(self) -> str | None:
        """ETag of the cached menu schema, or None before the first fetch."""
        return self._menu_etag

    def menu_schema(self) -> dict[str, Any]:
        """The menu as the agent reads it, cached in memory.

        Revalidated with If-None-Match at most every ``menu_ttl_seconds``. If the hub is
        unreachable and a menu is cached, the cached one is returned.
        """
        with self._menu_lock:
            now = self._clock()
            fresh = self._menu_checked_at is not None and now - self._menu_checked_at < self._menu_ttl
            if self._menu is not None and fresh:
                return self._menu
            headers = {"If-None-Match": self._menu_etag} if self._menu is not None and self._menu_etag else None
            try:
                resp, data = self._request("GET", MENU_PATH, headers=headers)
            except HubUnavailable:
                if self._menu is None:
                    raise
                logger.warning("hub GET %s unreachable; serving the cached menu", MENU_PATH)
                self._menu_checked_at = now  # do not hammer an offline hub on every tool call
                return self._menu
            if resp.status_code == 304 and self._menu is not None:
                self._menu_checked_at = now
                return self._menu
            if data is None:
                raise HubUnavailable("menu schema answer had no body", status=resp.status_code, code="HUB_BAD_ANSWER")
            self._menu = data
            self._menu_etag = resp.headers.get("etag")
            self._menu_checked_at = now
            return data

    def quote(self, fulfillment: dict[str, Any], cart: dict[str, Any]) -> dict[str, Any]:
        """Price a cart; stores nothing. Returns the 200 body as-is: check ``body["ok"]``."""
        return self._json("POST", "/integrations/ai-orders/quote", json={"fulfillment": fulfillment, "cart": cart})

    # ---- writes ------------------------------------------------------------------------

    def create(
        self,
        external_order_id: str,
        caller: dict[str, Any],
        fulfillment: dict[str, Any],
        cart: dict[str, Any],
    ) -> dict[str, Any]:
        """Create the order. The Idempotency-Key always equals ``external_order_id``."""
        if not isinstance(external_order_id, str) or not EXTERNAL_ORDER_ID_RE.fullmatch(external_order_id):
            raise ValueError("external_order_id must match ^[A-Za-z0-9._:-]{1,80}$")
        body = {"externalOrderId": external_order_id, "caller": caller, "fulfillment": fulfillment, "cart": cart}
        return self._write("/integrations/ai-orders", body, external_order_id, timeout=self._create_timeout)

    def revise(
        self,
        order_id: str,
        expected_revision: int,
        fulfillment: dict[str, Any],
        cart: dict[str, Any],
        idempotency_key: str,
    ) -> dict[str, Any]:
        """Replace the whole cart of an order still waiting for staff."""
        body = {"expectedRevision": expected_revision, "fulfillment": fulfillment, "cart": cart}
        return self._write(f"{self._order_path(order_id)}/revise", body, idempotency_key)

    def cancel(self, order_id: str, expected_revision: int, reason: str, idempotency_key: str) -> dict[str, Any]:
        if not isinstance(reason, str) or not 1 <= len(reason) <= CANCEL_REASON_MAX:
            raise ValueError(f"cancel reason must be 1..{CANCEL_REASON_MAX} characters")
        body = {"expectedRevision": expected_revision, "reason": reason}
        return self._write(f"{self._order_path(order_id)}/cancel", body, idempotency_key)

    def transcript(self, order_id: str, lines: list[dict[str, Any]]) -> dict[str, Any] | None:
        """Send the redacted transcript. None when the shop keeps no transcripts (normal).

        Sent once, never retried: the route takes no Idempotency-Key and allows one
        transcript per order.
        """
        try:
            return self._json("POST", f"{self._order_path(order_id)}/transcript", json={"lines": lines}, retries=0)
        except HubError as exc:
            if exc.status == 403 and exc.code == "AI_TRANSCRIPTS_OFF":
                return None
            raise

    # ---- internals ---------------------------------------------------------------------

    @staticmethod
    def _order_path(order_id: str) -> str:
        if not isinstance(order_id, str) or not _ORDER_ID_RE.fullmatch(order_id):
            raise ValueError("order_id is not a hub order id")
        return f"/integrations/ai-orders/{order_id}"

    def _write(self, path: str, body: dict[str, Any], idempotency_key: str, *,
               timeout: httpx.Timeout | None = None) -> dict[str, Any]:
        if not isinstance(idempotency_key, str) or not _IDEMPOTENCY_KEY_RE.fullmatch(idempotency_key):
            raise ValueError("idempotency_key must be 1..200 printable characters without spaces")
        return self._json(
            "POST", path, json=body, headers={"Idempotency-Key": idempotency_key}, retry_in_progress=True,
            timeout=timeout,
        )

    def _json(self, method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        resp, data = self._request(method, path, **kwargs)
        if data is None:
            raise HubUnavailable("hub answered without a body", status=resp.status_code, code="HUB_BAD_ANSWER")
        return data

    def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retries: int | None = None,
        retry_in_progress: bool = False,
        timeout: httpx.Timeout | None = None,
    ) -> tuple[httpx.Response, dict[str, Any] | None]:
        """One call with the retry rules. Returns (response, parsed body or None on 304).

        Every attempt sends the same headers, so a retried write keeps its Idempotency-Key.
        """
        if retries is None:
            retries = self._retries
        attempt = 0
        waited_for_rate_limit = False
        while True:
            failure: HubError
            try:
                resp = self._http.request(method, path, json=json, headers=headers,
                                          **({} if timeout is None else {"timeout": timeout}))
            except httpx.HTTPError as exc:
                # Exception type only: its text can carry the URL and nothing else useful.
                kind = type(exc).__name__
                logger.warning("hub %s %s failed: %s", method, path, kind)
                failure = HubUnavailable(f"hub unreachable ({kind})", code="HUB_UNREACHABLE", retryable=True)
            else:
                status = resp.status_code
                if status == 304:
                    logger.info("hub %s %s -> 304", method, path)
                    return resp, None
                try:
                    data = resp.json()
                except ValueError:
                    data = None
                if not isinstance(data, dict):
                    logger.warning("hub %s %s -> %s code=HUB_BAD_ANSWER", method, path, status)
                    failure = HubUnavailable(
                        "hub answer was not a JSON object", status=status, code="HUB_BAD_ANSWER", retryable=True
                    )
                elif 200 <= status < 300:
                    logger.info("hub %s %s -> %s", method, path, status)
                    return resp, data
                else:
                    err = data.get("error")
                    err = err if isinstance(err, dict) else {}
                    code = str(err.get("code") or "UNKNOWN")
                    details = err.get("details")
                    fields: dict[str, Any] = dict(
                        status=status,
                        code=code,
                        retryable=bool(err.get("retryable", False)),
                        details=details if isinstance(details, dict) else None,
                        request_id=str(err["requestId"]) if err.get("requestId") else None,
                    )
                    message = str(err.get("message") or "hub error")
                    logger.warning(
                        "hub %s %s -> %s code=%s requestId=%s", method, path, status, code, fields["request_id"]
                    )
                    if status == 429:
                        retry_after = _parse_retry_after(resp.headers.get("retry-after"))
                        if (
                            not waited_for_rate_limit
                            and retry_after is not None
                            and retry_after <= MAX_RETRY_AFTER_SECONDS
                        ):
                            waited_for_rate_limit = True
                            self._sleep(retry_after)
                            continue
                        raise HubRateLimited(message, retry_after=retry_after, **fields)
                    if status >= 500:
                        failure = HubUnavailable(message, **fields)
                    elif retry_in_progress and status == 409 and code == "IDEMPOTENCY_IN_PROGRESS":
                        failure = HubError(message, **fields)
                    elif status == 422 and code == "ORDER_NOT_PRICEABLE":
                        raise HubNotPriceable(message, **fields)
                    else:
                        raise HubError(message, **fields)
            if attempt >= retries:
                raise failure
            self._sleep(RETRY_BACKOFF_SECONDS[min(attempt, len(RETRY_BACKOFF_SECONDS) - 1)])
            attempt += 1
