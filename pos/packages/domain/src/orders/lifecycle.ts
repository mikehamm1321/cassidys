import {
  AFTER_SALE_STATUSES,
  type Fulfillment,
  type FulfillmentStatus,
  type PaymentStatus,
} from '@cassidys/contracts';

/**
 * Fulfillment state machine (BLUEPRINT §8.3), as a table (M3-T03).
 *
 *   DRAFT ─submit─► ACCEPTED ─fire─► IN_PRODUCTION ─bump─► READY ─► PICKED_UP / SERVED / OUT_FOR_DELIVERY ─► DELIVERED ─► COMPLETED
 *   cancel from DRAFT…READY; COMPLETED needs payment settled: PAID, COMPED or refunded (§8.3).
 *   The kitchen screen's last bump is the READY step, and its recall of a ticket takes a READY
 *   order back to IN_PRODUCTION (Q-91); once the food has left, a recall changes nothing.
 *   After the food left (PICKED_UP…COMPLETED) a manager may still cancel (Q-81), with its own
 *   event so reports and the kitchen can tell it from a cancel before the food was made.
 *
 * Payment is a separate machine (§8.4) derived from payments; this table only
 * reads it. Scheduled orders stay ACCEPTED until the worker fires them (M4-T10).
 */
export type FulfillmentType = Fulfillment['type'];

export type LifecycleEventType =
  | 'OrderSubmitted'
  | 'OrderFired'
  | 'OrderReady'
  | 'OrderKitchenRecalled'
  | 'OrderPickedUp'
  | 'OrderServed'
  | 'OrderOutForDelivery'
  | 'OrderDelivered'
  | 'OrderDeliveryFailed'
  | 'OrderDeliveryRetryAuthorized'
  | 'OrderDeliveryCancelled'
  | 'OrderCompleted'
  | 'OrderCancelled'
  | 'OrderCancelledAfterSale';

interface Transition {
  from: readonly FulfillmentStatus[];
  to: FulfillmentStatus;
  /** Only these fulfillment types may take this step. */
  only?: readonly FulfillmentType[];
  /** COMPLETED requires the order to be settled. */
  requiresPayment?: boolean;
}

export const LIFECYCLE: Readonly<Record<LifecycleEventType, Transition>> = {
  OrderSubmitted: { from: ['DRAFT'], to: 'ACCEPTED' },
  OrderFired: { from: ['ACCEPTED'], to: 'IN_PRODUCTION' },
  OrderReady: { from: ['IN_PRODUCTION'], to: 'READY' },
  // Q-91: the kitchen takes a bumped ticket back while the order is still in the shop.
  OrderKitchenRecalled: { from: ['READY'], to: 'IN_PRODUCTION' },
  OrderPickedUp: { from: ['READY'], to: 'PICKED_UP', only: ['PICKUP', 'CATERING'] },
  OrderServed: { from: ['READY'], to: 'SERVED', only: ['DINE_IN'] },
  OrderOutForDelivery: { from: ['READY'], to: 'OUT_FOR_DELIVERY', only: ['DELIVERY'] },
  OrderDelivered: { from: ['OUT_FOR_DELIVERY'], to: 'DELIVERED', only: ['DELIVERY'] },
  OrderDeliveryFailed: { from: ['OUT_FOR_DELIVERY'], to: 'OUT_FOR_DELIVERY', only: ['DELIVERY'] },
  OrderDeliveryRetryAuthorized: { from: ['OUT_FOR_DELIVERY'], to: 'READY', only: ['DELIVERY'] },
  OrderDeliveryCancelled: { from: ['OUT_FOR_DELIVERY'], to: 'CANCELLED', only: ['DELIVERY'] },
  OrderCompleted: {
    from: ['PICKED_UP', 'SERVED', 'DELIVERED'],
    to: 'COMPLETED',
    requiresPayment: true,
  },
  OrderCancelled: { from: ['DRAFT', 'ACCEPTED', 'IN_PRODUCTION', 'READY'], to: 'CANCELLED' },
  OrderCancelledAfterSale: { from: AFTER_SALE_STATUSES, to: 'CANCELLED' },
};

/** Statuses in which the cart may still change (revisions after sending create MODIFIED tickets, M4). */
export const EDITABLE_STATUSES: readonly FulfillmentStatus[] = [
  'DRAFT',
  'ACCEPTED',
  'IN_PRODUCTION',
  'READY',
];

/** Statuses in which the kitchen already has the order: voiding a line needs ORDER_VOID_SENT (Q-07). */
export const SENT_STATUSES: readonly FulfillmentStatus[] = ['IN_PRODUCTION', 'READY'];

/**
 * Payment states that let an order complete (§8.3; HOUSE_ACCOUNT handling comes with M6).
 * A refunded order was paid and a manager gave money back (M6-T09): nothing is owed, so it
 * can close like any paid order.
 */
export const SETTLED_PAYMENT_STATUSES: readonly PaymentStatus[] = [
  'PAID',
  'COMPED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
];

export type LifecycleRefusal = 'ILLEGAL_TRANSITION' | 'WRONG_FULFILLMENT_TYPE' | 'PAYMENT_REQUIRED';

export type LifecycleOutcome =
  { ok: true; to: FulfillmentStatus } | { ok: false; code: LifecycleRefusal; message: string };

export function isLifecycleEvent(type: string): type is LifecycleEventType {
  return Object.hasOwn(LIFECYCLE, type);
}

export function nextStatus(
  event: LifecycleEventType,
  from: FulfillmentStatus,
  ctx: { fulfillmentType: FulfillmentType; paymentStatus: PaymentStatus },
): LifecycleOutcome {
  const t = LIFECYCLE[event];
  if (!t.from.includes(from)) {
    return {
      ok: false,
      code: 'ILLEGAL_TRANSITION',
      message: `${event} is not allowed while the order is ${pretty(from)}`,
    };
  }
  if (t.only !== undefined && !t.only.includes(ctx.fulfillmentType)) {
    return {
      ok: false,
      code: 'WRONG_FULFILLMENT_TYPE',
      message: `${event} does not apply to a ${pretty(ctx.fulfillmentType)} order`,
    };
  }
  if (t.requiresPayment === true && !SETTLED_PAYMENT_STATUSES.includes(ctx.paymentStatus)) {
    return {
      ok: false,
      code: 'PAYMENT_REQUIRED',
      message: `The order is ${pretty(ctx.paymentStatus)}; it completes once it is paid`,
    };
  }
  return { ok: true, to: t.to };
}

function pretty(s: string): string {
  return s.toLowerCase().replaceAll('_', ' ');
}
