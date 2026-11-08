import type { Cart, Fulfillment, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { applyOrderEvents, initialOrderState, systemIdGen } from '@cassidys/domain';
import type { LocalOrder } from '../outbox/types';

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
  const state = initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: order.fulfillment,
    cart: order.cart,
  });
  // Selection references need the hub's CRM snapshot and do not change the local cart.
  return applyOrderEvents(
    state,
    events.filter((event) => event.type !== 'CustomerSelected'),
  ).cart;
}

/** True when the hub has every change, so its quote describes this exact cart. */
export function isConfirmed(order: LocalOrder): boolean {
  return order.queued === 0 && order.snapshot !== undefined;
}
