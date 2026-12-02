import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@cassidys/ui';
import type { LocalOrder } from '../outbox/types';
import type { OrderClient } from '../sync/orderClient';

/**
 * Job 6 (w84): after cash, a refund or a card payment the order screen asks the hub for the
 * order again. When that ask fails the ticket used to keep the old balance with no hint.
 * Now a failed refresh marks the ticket "Not up to date" until one succeeds: by its Refresh
 * button, or by itself on the next good answer from the hub.
 */
export interface OrderRefresh {
  /** The last refresh failed (or the hub said the order moved on and it could not be fetched). */
  stale: boolean;
  refreshing: boolean;
  /** Asks the hub for the order (the given one, or the one on screen) and shows its answer. */
  refresh: (target?: LocalOrder) => Promise<void>;
}

export interface OrderRefreshOptions {
  client: OrderClient;
  order: LocalOrder;
  onOrderChanged: (order: LocalOrder) => void;
  /**
   * Changes on every health probe the hub answered well (undefined while it does not):
   * a stale ticket tries again then.
   */
  hubAnswered?: number | undefined;
  /**
   * Bumped by the shell when the live feed said this order moved on and fetching it failed.
   * Only changes after the screen opened count.
   */
  hubMoved?: number | undefined;
}

export function useOrderRefresh({
  client,
  order,
  onOrderChanged,
  hubAnswered,
  hubMoved,
}: OrderRefreshOptions): OrderRefresh {
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef({ order, onOrderChanged, stale });
  latest.current = { order, onOrderChanged, stale };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** Only the newest ask may set the mark: an older answer arriving late says nothing. */
  const asked = useRef(0);
  const refresh = useCallback(
    async (target?: LocalOrder) => {
      const which = target ?? latest.current.order;
      const mine = ++asked.current;
      setRefreshing(true);
      try {
        const fresh = await client.reload(which);
        if (!mounted.current || mine !== asked.current) return;
        setStale(false);
        latest.current.onOrderChanged(fresh);
      } catch {
        if (mounted.current && mine === asked.current) setStale(true);
      } finally {
        if (mounted.current && mine === asked.current) setRefreshing(false);
      }
    },
    [client],
  );

  const movedAtOpen = useRef(hubMoved);
  useEffect(() => {
    if (hubMoved === movedAtOpen.current) return;
    movedAtOpen.current = hubMoved;
    setStale(true);
  }, [hubMoved]);

  useEffect(() => {
    if (hubAnswered === undefined) return;
    const now = latest.current;
    // Changes still waiting for the hub are newer than its copy: never replace them.
    if (!now.stale || now.order.queued > 0) return;
    void refresh();
  }, [hubAnswered, refresh]);

  return { stale, refreshing, refresh };
}

/** Said on the ticket while the mark is showing. */
export const NOT_UP_TO_DATE =
  'Not up to date. The hub did not answer, so this ticket may be missing a payment or a change.';
/** Said when Finish & pay (or Pay) is pressed while the mark is showing. */
export const refreshBeforePaying = (button: 'Finish & pay' | 'Pay'): string =>
  `This ticket is not up to date, so what is due may be wrong. Press Refresh on the ticket, then ${button}.`;

export function NotUpToDate({
  refreshing,
  onRefresh,
}: {
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="pos-banner pos-banner-warning pos-ticket-stale" role="status">
      <p className="pos-ticket-stale-text">{NOT_UP_TO_DATE}</p>
      <Button variant="secondary" loading={refreshing} onClick={onRefresh}>
        Refresh
      </Button>
    </div>
  );
}
