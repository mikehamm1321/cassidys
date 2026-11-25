import type { Fulfillment, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { ApiError, getOrder, idempotencyKey, request } from '../api';
import { holdInitialDelivery } from '../outbox/initialDelivery';
import type {
  LocalOrder,
  NewOutboxEntry,
  OutboxEntry,
  OutboxKind,
  OutboxStore,
} from '../outbox/types';
import {
  customerWaiting,
  foldOrderEdits,
  localFromSnapshot,
  newOrderId,
  startedLocally,
} from './localOrder';

/**
 * The order screen's one way to the hub (M3-T13). Every call goes to the hub
 * first; when the hub does not answer, the call is queued in the terminal
 * outbox with the Idempotency-Key it was first sent with, the cart is folded
 * locally so the cashier can keep going, and the queue is replayed in order
 * once the hub is back (see `../outbox`). Once an order has anything queued,
 * every later call for it queues too: order matters.
 *
 * The terminal never prices: a queued change shows without a price until the
 * hub's snapshot for it arrives (ADR-0004).
 */

export type ApplyResult =
  | { kind: 'confirmed'; order: LocalOrder }
  | { kind: 'queued'; order: LocalOrder }
  /** The hub had a newer revision (another terminal); `order` is the reloaded one. */
  | { kind: 'conflict'; order: LocalOrder };

export interface SendResult {
  order: LocalOrder;
  /** True when submit (and fire) wait in the queue for the hub. */
  queued: boolean;
  /** The hub accepted the order but refused to fire it (a real answer, not a blip). */
  fireError?: unknown;
}

export interface OrderClient {
  start(fulfillment: Fulfillment): Promise<LocalOrder>;
  apply(
    order: LocalOrder,
    events: readonly OrderEditEvent[],
    overrideId?: string,
  ): Promise<ApplyResult>;
  /** Submit, then FIRE unless the order is scheduled. */
  send(order: LocalOrder): Promise<SendResult>;
  discard(order: LocalOrder, reason: string, overrideId?: string): Promise<void>;
  reload(order: LocalOrder): Promise<LocalOrder>;
}

/** True when the hub did not answer, or asked to try again later: queue, do not fail. */
export function isHubAway(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 0 || error.status >= 500 || error.retryable)
  );
}

/** Sends one call exactly as first intended: same path, body and Idempotency-Key. */
export function deliver(
  entry: Pick<OutboxEntry, 'path' | 'body' | 'idempotencyKey'>,
): Promise<unknown> {
  return request<unknown>('POST', entry.path, {
    body: entry.body,
    headers: { 'idempotency-key': entry.idempotencyKey },
  });
}

/** Structural equality of two JSON values, key order aside (lines come from the hub's JSON). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((k) => left[k] !== undefined);
  if (keys.length !== Object.keys(right).filter((k) => right[k] !== undefined).length) return false;
  return keys.every((k) => sameJson(left[k], right[k]));
}

/**
 * Owner note 7 (2026-11-25): after a revision conflict, may the same cart change go to the
 * reloaded order once more by itself? Only for cart lines, and only when it still means what
 * the cashier meant:
 * - every event is `LineAdded`, `LineChanged` or `LineVoided` (discounts, the order type, the
 *   customer and anything touching payment keep the reload and "Tap again");
 * - the order is in the same fulfillment and payment state as when the change was made (sent,
 *   paid or cancelled meanwhile: the cashier looks first);
 * - an added line is not on the order yet;
 * - a changed or removed line is still there exactly as the cashier saw it (another terminal
 *   removed or changed it: their change stands).
 */
export function reappliesAfterConflict(
  before: LocalOrder,
  reloaded: LocalOrder,
  events: readonly OrderEditEvent[],
): boolean {
  const was = before.snapshot;
  const now = reloaded.snapshot;
  if (events.length === 0 || was === undefined || now === undefined || reloaded.queued > 0)
    return false;
  if (was.fulfillmentStatus !== now.fulfillmentStatus || was.paymentStatus !== now.paymentStatus)
    return false;
  if (now.fulfillmentStatus === 'CANCELLED' || now.fulfillmentStatus === 'COMPLETED') return false;
  const lineOf = (order: LocalOrder, lineId: string) =>
    order.cart.lines.find((l) => l.lineId === lineId);
  return events.every((event) => {
    switch (event.type) {
      case 'LineAdded':
        return lineOf(reloaded, event.line.lineId) === undefined;
      case 'LineChanged':
      case 'LineVoided': {
        const seen = lineOf(before, event.lineId);
        const current = lineOf(reloaded, event.lineId);
        return seen !== undefined && current !== undefined && sameJson(seen, current);
      }
      default:
        return false;
    }
  });
}

const orderPath = (id: string, suffix = ''): string =>
  `/v1/orders/${encodeURIComponent(id)}${suffix}`;

/**
 * The local order after events were queued, as far as its customer goes: a choice now waits
 * for the hub and, for a customer typed while the hub was away (Q-94), the name and phone
 * are kept to show. A later choice replaces a typed one. Events that say nothing about the
 * customer leave the order as it was.
 */
function withQueuedCustomer(order: LocalOrder, events: readonly OrderEditEvent[]): LocalOrder {
  const waiting = customerWaiting(events);
  if (!waiting.pending) return order;
  const { typedCustomer: _typed, ...rest } = order;
  return {
    ...rest,
    customerSelectionPending: true,
    ...(waiting.typed === undefined ? {} : { typedCustomer: waiting.typed }),
  };
}

export function createOrderClient(
  store: OutboxStore,
  now: () => Date = () => new Date(),
): OrderClient {
  const entryFor = (
    orderId: string,
    kind: OutboxKind,
    path: string,
    body: unknown,
  ): NewOutboxEntry => ({
    id: crypto.randomUUID(),
    orderId,
    kind,
    path,
    body,
    idempotencyKey: idempotencyKey(),
    createdAt: now().toISOString(),
  });

  /** Deliver now, or queue when the hub is away; any real refusal is thrown. */
  const deliverOrQueue = async (
    entry: NewOutboxEntry,
  ): Promise<{ sent: true; body: unknown } | { sent: false }> => {
    try {
      return { sent: true, body: await deliver(entry) };
    } catch (error) {
      if (!isHubAway(error)) throw error;
      await store.enqueue(entry);
      return { sent: false };
    }
  };

  const reload = async (order: LocalOrder): Promise<LocalOrder> =>
    localFromSnapshot(await getOrder(order.id), order);

  return {
    async start(fulfillment) {
      const id = newOrderId();
      const startedAt = now().toISOString();
      const entry = entryFor(id, 'create', '/v1/orders', {
        id,
        channel: 'COUNTER',
        fulfillment,
        cart: { lines: [], couponCodes: [] },
      });
      const result = await deliverOrQueue(entry);
      return result.sent
        ? localFromSnapshot(result.body as OrderSnapshot)
        : startedLocally(id, fulfillment, startedAt);
    },

    async apply(order, events, overrideId) {
      const edits = foldOrderEdits(order, events);
      const repeating = events.some((event) => event.type === 'PreviousOrderRepeated');
      const entry = entryFor(order.id, 'revise', orderPath(order.id, '/revise'), {
        expectedRevision: order.nextExpectedRevision,
        events,
        ...(overrideId === undefined ? {} : { overrideId }),
      });
      const queued = (): ApplyResult => ({
        kind: 'queued',
        order: withQueuedCustomer(
          {
            ...order,
            ...edits,
            nextExpectedRevision: order.nextExpectedRevision + 1,
            queued: order.queued + 1,
          },
          events,
        ),
      });
      if (order.queued > 0) {
        await store.enqueue(entry, repeating ? queued().order : undefined);
        return queued();
      }
      // The reviewed repeat is an explicit intent: a reload during the first request must retain it.
      const release = repeating ? holdInitialDelivery(store, entry.id) : undefined;
      try {
        if (repeating) await store.enqueue(entry, queued().order);
        try {
          const snapshot = (await deliver(entry)) as OrderSnapshot;
          if (repeating)
            await store.remove(entry.id, {
              order: localFromSnapshot(snapshot, order),
              expectedRevision: order.nextExpectedRevision + 1,
            });
          return { kind: 'confirmed', order: localFromSnapshot(snapshot, order) };
        } catch (error) {
          if (isHubAway(error)) {
            if (!repeating) await store.enqueue(entry);
            return queued();
          }
          if (repeating && error instanceof ApiError && error.status >= 400 && error.status < 500)
            await store.remove(entry.id, {
              order,
              expectedRevision: order.nextExpectedRevision + 1,
            });
          if (error instanceof ApiError && error.status === 409) {
            // Not a stale ticket: reloading and tapping again would only repeat the refusal.
            if (
              error.code === 'CUSTOMER_VERSION_CONFLICT' ||
              error.code === 'ORDER_PAYMENT_ADJUSTMENT_REQUIRED'
            )
              throw error;
            if (repeating && error.code !== 'ORDER_REVISION_CONFLICT') throw error;
            return { kind: 'conflict', order: await reload(order) };
          }
          throw error;
        }
      } finally {
        release?.();
      }
    },

    async send(order) {
      const scheduled = order.fulfillment.scheduledAt !== undefined;
      const submit = entryFor(order.id, 'submit', orderPath(order.id, '/submit'), {
        expectedRevision: order.nextExpectedRevision,
      });
      const fireAfter = (expectedRevision: number): NewOutboxEntry =>
        entryFor(order.id, 'fire', orderPath(order.id, '/fulfillment'), {
          expectedRevision,
          action: 'FIRE',
        });
      const queueFromSubmit = async (): Promise<SendResult> => {
        await store.enqueue(submit);
        let next = order.nextExpectedRevision + 1;
        let queued = order.queued + 1;
        if (!scheduled) {
          await store.enqueue(fireAfter(next));
          next += 1;
          queued += 1;
        }
        return { order: { ...order, nextExpectedRevision: next, queued }, queued: true };
      };
      if (order.queued > 0) return queueFromSubmit();

      let accepted: OrderSnapshot;
      try {
        accepted = (await deliver(submit)) as OrderSnapshot;
      } catch (error) {
        if (isHubAway(error)) return queueFromSubmit();
        throw error;
      }
      if (scheduled) return { order: localFromSnapshot(accepted, order), queued: false };

      const fire = fireAfter(accepted.revision);
      try {
        const fired = (await deliver(fire)) as OrderSnapshot;
        return { order: localFromSnapshot(fired, order), queued: false };
      } catch (error) {
        if (isHubAway(error)) {
          await store.enqueue(fire);
          return {
            order: {
              ...localFromSnapshot(accepted, order),
              nextExpectedRevision: accepted.revision + 1,
              queued: 1,
            },
            queued: true,
          };
        }
        return { order: localFromSnapshot(accepted, order), queued: false, fireError: error };
      }
    },

    async discard(order, reason, overrideId) {
      // The hub never heard of it: dropping the queued calls is the whole cancellation.
      if (order.snapshot === undefined && order.queued > 0) {
        await store.removeOrder(order.id);
        return;
      }
      const entry = entryFor(order.id, 'cancel', orderPath(order.id, '/cancel'), {
        expectedRevision: order.nextExpectedRevision,
        reason,
        ...(overrideId === undefined ? {} : { overrideId }),
      });
      if (order.queued > 0) {
        await store.enqueue(entry);
        return;
      }
      await deliverOrQueue(entry);
    },

    reload,
  };
}
