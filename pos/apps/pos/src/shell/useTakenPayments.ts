import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OrderSnapshot } from '@cassidys/contracts';
import type { StatusState } from '@cassidys/ui';
import { ApiError, getOrder } from '../api';
import type { OutboxStore, TakenPayment } from '../outbox/types';
import { mergeTaken, withTaken, withoutTaken, type HubView } from '../payments/takenPayments';

/** An order is asked about again at most this often (another terminal may have changed it). */
export const TAKEN_RECHECK_MS = 60_000;

export interface TakenPaymentsOptions {
  /** The terminal's store (the notes live beside the queue); undefined until it has opened. */
  store: OutboxStore | undefined;
  /** The staff session: the hub answers order reads only to someone signed in. */
  sessionId: string | undefined;
  hub: StatusState;
  /** Counts hub probes: each one is a chance to look again, at most once a minute per order. */
  probes: number;
  /** Orders with changes still waiting on this terminal: the hub has nothing to say about those yet. */
  waitingOrderIds: ReadonlySet<string>;
  /** A note could not be saved or removed in the terminal's store: it will not survive a reload. */
  onStoreError?: ((what: 'save' | 'remove') => void) | undefined;
  /** Reads one order from the hub (tests hand in their own). */
  read?: (orderId: string) => Promise<OrderSnapshot>;
  /** The clock for the once-a-minute limit (tests hand in their own). */
  now?: () => number;
}

export interface TakenPayments {
  taken: readonly TakenPayment[];
  /** The hub's latest word on each noted order it knows. */
  hubViews: ReadonlyMap<string, HubView>;
  /** Orders the hub answered "not found" for: it never took them. */
  unknownOrderIds: ReadonlySet<string>;
  note: (taken: TakenPayment) => void;
  /** A person removed the reminder. Nothing else ever does. */
  remove: (orderId: string) => void;
  /** The hub's word on an order this terminal just read or changed (no extra request). */
  seen: (snapshot: OrderSnapshot) => void;
}

const systemNow = () => Date.now();

/**
 * R-76: the payments taken on this terminal while the hub was away, kept in the terminal's
 * store, with the hub's current word on each order so the reminder can say what to do.
 *
 * A note is never removed here. An order the hub shows paid may have been paid a second time
 * on another terminal (the notes are on this terminal only), and a comped or cancelled order
 * means money to give back: only a person can tell, so only a person removes a reminder.
 */
export function useTakenPayments({
  store,
  sessionId,
  hub,
  probes,
  waitingOrderIds,
  onStoreError,
  read = getOrder,
  now = systemNow,
}: TakenPaymentsOptions): TakenPayments {
  const [taken, setTaken] = useState<readonly TakenPayment[]>([]);
  const [hubViews, setHubViews] = useState<ReadonlyMap<string, HubView>>(new Map());
  const [unknown, setUnknown] = useState<ReadonlySet<string>>(new Set());
  const storeRef = useRef(store);
  storeRef.current = store;
  const onStoreErrorRef = useRef(onStoreError);
  onStoreErrorRef.current = onStoreError;
  /** When each order was last asked about. */
  const askedAt = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (store === undefined) return;
    let cancelled = false;
    void store.listTakenPayments().then(
      (stored) => {
        // A note made while the store was being read stays (and the newer one of an order wins).
        if (!cancelled) setTaken((sinceLoad) => mergeTaken(stored, sinceLoad));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [store]);

  const note = useCallback((payment: TakenPayment) => {
    setTaken((list) => withTaken(list, payment));
    const saved = storeRef.current?.noteTakenPayment(payment);
    if (saved === undefined) onStoreErrorRef.current?.('save');
    else
      saved.catch(() => {
        onStoreErrorRef.current?.('save');
      });
  }, []);

  const forget = (orderId: string) => {
    askedAt.current.delete(orderId);
    setHubViews((views) => {
      if (!views.has(orderId)) return views;
      const next = new Map(views);
      next.delete(orderId);
      return next;
    });
    setUnknown((ids) => {
      if (!ids.has(orderId)) return ids;
      const next = new Set(ids);
      next.delete(orderId);
      return next;
    });
  };
  const remove = useCallback((orderId: string) => {
    setTaken((list) => withoutTaken(list, orderId));
    forget(orderId);
    storeRef.current?.clearTakenPayment(orderId).catch(() => {
      onStoreErrorRef.current?.('remove');
    });
  }, []);

  const takenRef = useRef(taken);
  takenRef.current = taken;
  const learn = useCallback((orderId: string, snapshot: OrderSnapshot) => {
    setHubViews((views) => {
      const known = views.get(orderId);
      if (
        known?.displayNumber === snapshot.displayNumber &&
        known.fulfillmentStatus === snapshot.fulfillmentStatus &&
        known.paymentStatus === snapshot.paymentStatus
      )
        return views;
      return new Map(views).set(orderId, {
        displayNumber: snapshot.displayNumber,
        fulfillmentStatus: snapshot.fulfillmentStatus,
        paymentStatus: snapshot.paymentStatus,
      });
    });
    setUnknown((ids) => {
      if (!ids.has(orderId)) return ids;
      const next = new Set(ids);
      next.delete(orderId);
      return next;
    });
  }, []);
  const seen = useCallback(
    (snapshot: OrderSnapshot) => {
      if (takenRef.current.some((t) => t.orderId === snapshot.id)) learn(snapshot.id, snapshot);
    },
    [learn],
  );

  // Which orders can be asked about now: noted, and nothing of theirs still waiting here.
  const askable = useMemo(
    () =>
      taken
        .map((t) => t.orderId)
        .filter((id) => !waitingOrderIds.has(id))
        .sort()
        .join(','),
    [taken, waitingOrderIds],
  );
  useEffect(() => {
    if (sessionId === undefined || hub === 'down' || askable === '') return;
    const at = now();
    for (const orderId of askable.split(',')) {
      const last = askedAt.current.get(orderId);
      if (last !== undefined && at - last < TAKEN_RECHECK_MS) continue;
      askedAt.current.set(orderId, at);
      void read(orderId).then(
        (snapshot) => {
          // An answer that arrives after this effect ran again is still the hub's word.
          if (mounted.current) learn(orderId, snapshot);
        },
        (error: unknown) => {
          // Only a plain "no such order" says the hub never took it. Anything else (the hub
          // away, a session that ended) says nothing: ask again at the next probe.
          if (!(error instanceof ApiError) || error.status !== 404) {
            askedAt.current.delete(orderId);
            return;
          }
          if (mounted.current)
            setUnknown((ids) => (ids.has(orderId) ? ids : new Set(ids).add(orderId)));
        },
      );
    }
  }, [askable, sessionId, hub, probes, read, now, learn]);

  return { taken, hubViews, unknownOrderIds: unknown, note, remove, seen };
}
