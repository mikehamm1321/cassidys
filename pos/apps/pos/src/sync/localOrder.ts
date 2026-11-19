import type { Cart, Fulfillment, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { applyOrderEvents, initialOrderState, systemIdGen } from '@cassidys/domain';
import type { LocalOrder, OutboxEntry } from '../outbox/types';

export const EMPTY_CART: Cart = { lines: [], couponCodes: [], declinedComplimentary: [] };

/** Order ids are made on the device (UUIDv7; local-first skill), so an order started with the hub away keeps its identity. */
export function newOrderId(): string {
  return systemIdGen.next();
}

/** The hub's answer becomes the order on screen: nothing queued, prices current. */
export function localFromSnapshot(snapshot: OrderSnapshot, previous?: LocalOrder): LocalOrder {
  return {
    id: snapshot.id,
    fulfillment: snapshot.fulfillment,
    cart: snapshot.cart,
    snapshot,
    nextExpectedRevision: snapshot.revision,
    queued: 0,
    startedAt: previous?.startedAt ?? snapshot.createdAt,
  };
}

/**
 * The order as the hub shows it to someone without CUSTOMER_VIEW: no customer, no delivery
 * address (A7-04). The copy saved on a terminal was seen by whoever signed in before.
 */
export function withoutCustomerDetails(order: LocalOrder): LocalOrder {
  if (order.snapshot === undefined) return order;
  const { customer: _customer, delivery: _delivery, ...rest } = order.snapshot;
  return { ...order, snapshot: rest };
}

/** The drainer may confirm a selection before later cart calls. Track the remaining commands. */
export function reconcileOrder(
  order: LocalOrder,
  snapshot: OrderSnapshot | undefined,
  remaining: readonly OutboxEntry[],
): LocalOrder {
  if (snapshot && remaining.length === 0) return localFromSnapshot(snapshot, order);
  const customerSelectionPending = remaining.some(({ body }) => {
    if (!body || typeof body !== 'object' || !('events' in body) || !Array.isArray(body.events))
      return false;
    return body.events.some(
      (event: unknown) =>
        event !== null &&
        typeof event === 'object' &&
        'type' in event &&
        event.type === 'CustomerSelected',
    );
  });
  return {
    ...order,
    ...(snapshot ? { snapshot, nextExpectedRevision: snapshot.revision + remaining.length } : {}),
    queued: remaining.length,
    customerSelectionPending,
  };
}

/** An order the hub has not heard of yet: its create call sits first in the queue. */
export function startedLocally(
  id: string,
  fulfillment: Fulfillment,
  startedAt: string,
): LocalOrder {
  return { id, fulfillment, cart: EMPTY_CART, nextExpectedRevision: 1, queued: 1, startedAt };
}

/**
 * The cart after `events`, folded by the same reducer the hub runs, so what
 * the cashier sees while the hub is away is what the hub will store. Throws
 * `OrderEventError` for an impossible event (voiding a line that is gone).
 */
export function foldCart(order: LocalOrder, events: readonly OrderEditEvent[]): Cart {
  return foldOrderEdits(order, events).cart;
}

/** Preserve fulfillment intent too, so a later offline edit cannot restore an old type/zone. */
export function foldOrderEdits(
  order: LocalOrder,
  events: readonly OrderEditEvent[],
): Pick<LocalOrder, 'cart' | 'fulfillment'> {
  const state = initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: order.fulfillment,
    cart: order.cart,
  });
  // Selection references need the hub's CRM snapshot and do not change the local cart.
  const folded = applyOrderEvents(
    state,
    events.filter((event) => event.type !== 'CustomerSelected'),
  );
  return { cart: folded.cart, fulfillment: folded.fulfillment };
}

/** True when the hub has every change, so its quote describes this exact cart. */
export function isConfirmed(order: LocalOrder): boolean {
  return order.queued === 0 && order.snapshot !== undefined;
}
