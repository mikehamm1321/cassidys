import type { Db } from '@cassidys/database';

/**
 * Is this the customer's first order here (audit 2026-11-19, A1-08 / A2-05)? The hub
 * decides, from its own records: true when the customer has no other order at this
 * location that was sent before this one was started. A draft never sent, or an order
 * cancelled, was never a sale and does not count. Nothing is stored: the same question
 * asked again at any later re-price gets the same answer, because only orders started
 * before this one are counted.
 */
export type FirstOrderCheck = (
  customerId: string,
  order: { id: string; createdAt: string },
) => Promise<boolean>;

export function firstOrderCheck(db: Db, locationId: string | (() => string)): FirstOrderCheck {
  return async (customerId, order) => {
    const earlier = await db
      .selectFrom('orders')
      .select('id')
      .where('location_id', '=', typeof locationId === 'string' ? locationId : locationId())
      .where('customer_id', '=', customerId)
      .where('id', '!=', order.id)
      // Sent and not cancelled. Not "has a number": an order taken for a later day has none
      // until its day (Q-79) and is still an earlier order.
      .where('fulfillment_status', 'not in', ['DRAFT', 'CANCELLED'])
      // Started before this one; ids (time-ordered) break a tie in the same millisecond.
      .where((eb) =>
        eb.or([
          eb('created_at', '<', new Date(order.createdAt)),
          eb.and([eb('created_at', '=', new Date(order.createdAt)), eb('id', '<', order.id)]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return earlier === undefined;
  };
}
