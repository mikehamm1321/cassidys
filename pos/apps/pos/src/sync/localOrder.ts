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
  const waiting = customerWaiting(
    remaining.flatMap(({ body }) =>
      body && typeof body === 'object' && 'events' in body && Array.isArray(body.events)
        ? (body.events as unknown[])
        : [],
    ),
  );
  const { typedCustomer: _typed, ...rest } = order;
  return {
    ...rest,
    ...(snapshot ? { snapshot, nextExpectedRevision: snapshot.revision + remaining.length } : {}),
    queued: remaining.length,
    customerSelectionPending: waiting.pending,
    ...(waiting.typed === undefined ? {} : { typedCustomer: waiting.typed }),
  };
}

/**
 * What a run of queued events says about the order's customer: whether a choice is still
 * waiting for the hub, and (Q-94) the name and phone typed while the hub was away, unless a
 * later event chose or removed a customer. The events are as they were queued, so each is
 * looked at as data.
 */
export function customerWaiting(events: readonly unknown[]): {
  pending: boolean;
  typed: { name: string; phone: string } | undefined;
} {
  let pending = false;
  let typed: { name: string; phone: string } | undefined;
  for (const event of events) {
    if (event === null || typeof event !== 'object' || !('type' in event)) continue;
    if (event.type === 'CustomerSelected') {
      pending = true;
      typed = undefined;
    } else if (
      event.type === 'CustomerTyped' &&
      'name' in event &&
      'phone' in event &&
      typeof event.name === 'string' &&
      typeof event.phone === 'string'
    ) {
      pending = true;
      typed = { name: event.name, phone: event.phone };
    }
  }
  return { pending, typed };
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
    events
      .filter((event) => event.type !== 'CustomerSelected' && event.type !== 'CustomerTyped')
      // Note 9: a staff confirmation is judged by the hub against its own delivery check.
      .filter((event) => event.type !== 'DeliveryAreaConfirmed'),
  );
  return { cart: folded.cart, fulfillment: folded.fulfillment };
}

/** True when the hub has every change, so its quote describes this exact cart. */
export function isConfirmed(order: LocalOrder): boolean {
  return order.queued === 0 && order.snapshot !== undefined;
}
