import { useEffect, useState } from 'react';
import { listOrders } from '../api';

/** How often the order-type screen asks how many AI phone orders wait for a check. */
const POLL_MS = 15_000;

/**
 * AI phone orders waiting for a staff check (M7-T05): AI_PHONE drafts, filtered by the
 * hub so busy counter drafts never push them past the row limit. Checks while `active`
 * (signed in, on the order-type screen), again whenever `refreshKey` changes (the live
 * order feed), and every 15 seconds as a safety net; one request at a time. A failed
 * check keeps the last count rather than hiding waiting orders.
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
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!active) return;
    let cancelled = false,
      pending = false;
    const check = async () => {
      if (pending) return;
      pending = true;
      try {
        const drafts = await listOrders({ statuses: ['DRAFT'], channel, limit: 500 });
        if (!cancelled) setCount(drafts.filter((o) => o.channel === channel).length);
      } catch {
        // Keep the last count: the hub may be away for a moment.
      } finally {
        pending = false;
      }
    };
    void check();
    const timer = setInterval(() => {
      void check();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active, refreshKey, channel]);
  return count;
}
