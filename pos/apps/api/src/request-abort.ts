/**
 * R-102 (printer bench test, 2026-11-23). A screen stops waiting after 8 seconds and says
 * "Cannot reach the hub". When the hub was only slow (the database stalling on a write), its
 * log said nothing about how that request ended. `abortedRequestLog` is what the hub now
 * writes, once, as a warning: the route's pattern (the address as typed can carry a phone
 * number) and how long the screen had waited. The work itself is not stopped: a change that
 * was already under way still commits, as its idempotency key expects.
 */
export const ABORTED_REQUEST_MESSAGE = 'the screen stopped waiting before the hub answered';

export interface AbortedRequest {
  id: string;
  method: string;
  /** The route's pattern (`/orders/:id`), undefined when no route matched. */
  routePattern: string | undefined;
  /** The request's `upgrade` header: set on a live feed (WebSocket). */
  upgrade: string | undefined;
}

/** The warning's fields, or nothing when this ending is not a screen giving up. */
export function abortedRequestLog(
  request: AbortedRequest,
  startedMs: number | undefined,
  nowMs: number,
): { requestId: string; method: string; route: string; waitedMs: number } | undefined {
  // A live feed ends by closing its connection: that is how it always ends.
  if (request.upgrade !== undefined) return undefined;
  return {
    requestId: request.id,
    method: request.method,
    route: request.routePattern ?? 'unmatched',
    waitedMs: startedMs === undefined ? 0 : Math.max(0, Math.round(nowMs - startedMs)),
  };
}
