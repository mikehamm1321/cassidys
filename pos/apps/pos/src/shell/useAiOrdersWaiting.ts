import { useEffect, useRef, useState } from 'react';
import { listOrders } from '../api';

/** How often the shell asks how many web and AI phone orders wait for a person. */
const POLL_MS = 15_000;
/** Live order events closer together than this make one check (each one asks for 500 rows). */
export const EVENT_COALESCE_MS = 1_000;

/** One order waiting for a person: enough to tell how long it has waited. */
export interface WaitingOrder {
  id: string;
  createdAt: string;
}

/** What the last check found, and when the hub last answered it. */
export interface DraftOrdersWaiting {
  count: number;
  orders: readonly WaitingOrder[];
  /** Terminal time (ms) of the last answered check; undefined until the hub has answered. */
  answeredAt: number | undefined;
}

const NONE: DraftOrdersWaiting = { count: 0, orders: [], answeredAt: undefined };

/**
 * AI phone orders waiting for a staff check (M7-T05): AI_PHONE drafts, filtered by the
 * hub so busy counter drafts never push them past the row limit. Checks while `active`
 * (signed in), again within a second of a `refreshKey` change (the live order feed; a
 * burst of changes makes one check), and every 15
 * seconds as a safety net; one request at a time. A failed check keeps the last count
 * rather than hiding waiting orders.
 */
export function useAiOrdersWaiting(active: boolean, refreshKey = 0): number {
  return useDraftOrdersWaiting('AI_PHONE', active, refreshKey);
}

/**
 * The same for any channel whose orders arrive as drafts for a person: AI phone orders, and
 * orders from the shop's website (WEB, M8-T02b).
 */
export function useDraftOrdersWaiting(
  channel: 'AI_PHONE' | 'WEB',
  active: boolean,
  refreshKey = 0,
): number {
  return useDraftOrdersWatch(channel, active, refreshKey).count;
}

/**
 * The count with the waiting orders' ages and the time of the last answer, for the arrival
 * alert (w12): a failed check keeps everything as it was, so the alert can tell a quiet hub
 * from an empty queue. `now` is the terminal clock (tests use fake timers).
 */
export function useDraftOrdersWatch(
  channel: 'AI_PHONE' | 'WEB',
  active: boolean,
  refreshKey = 0,
  now: () => number = Date.now,
): DraftOrdersWaiting {
  const [state, setState] = useState<DraftOrdersWaiting>(NONE);
  // Read through a ref: a new clock function must not restart the polling.
  const clock = useRef(now);
  clock.current = now;
  /** The running poll's "check soon": live order events end up here. */
  const soon = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    let cancelled = false,
      pending = false,
      again = false;
    let coalesce: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (pending) {
        // An event came in while a check was on its way: its answer may predate the event.
        again = true;
        return;
      }
      pending = true;
      try {
        const drafts = await listOrders({ statuses: ['DRAFT'], channel, limit: 500 });
        if (!cancelled) {
          const orders = drafts
            .filter((o) => o.channel === channel)
            .map((o) => ({ id: o.id, createdAt: o.createdAt }));
          setState({ count: orders.length, orders, answeredAt: clock.current() });
        }
      } catch {
        // Keep the last count: the hub may be away for a moment.
      } finally {
        pending = false;
        if (again && !cancelled) {
          again = false;
          void check();
        }
      }
    };
    soon.current = () => {
      // Every order event on every terminal lands here: a burst becomes one check.
      if (coalesce !== undefined) return;
      coalesce = setTimeout(() => {
        coalesce = undefined;
        void check();
      }, EVENT_COALESCE_MS);
    };
    void check();
    const timer = setInterval(() => {
      void check();
    }, POLL_MS);
    return () => {
      cancelled = true;
      soon.current = undefined;
      clearInterval(timer);
      if (coalesce !== undefined) clearTimeout(coalesce);
    };
  }, [active, channel]);
  // A new `refreshKey` (the live order feed) asks for a check within a second, not at once.
  const seenKey = useRef(refreshKey);
  useEffect(() => {
    if (seenKey.current === refreshKey) return;
    seenKey.current = refreshKey;
    soon.current?.();
  }, [refreshKey]);
  return state;
}
