import { describe, expect, it } from 'vitest';
import type { FulfillmentStatus, OrderEventBody, PaymentStatus } from '@cassidys/contracts';
import {
  EDITABLE_STATUSES,
  LIFECYCLE,
  OrderEventError,
  applyOrderEvent,
  applyOrderEvents,
  initialOrderState,
  nextStatus,
  type FulfillmentType,
  type LifecycleEventType,
} from '../src/orders/index';

const ALL_STATUSES: FulfillmentStatus[] = [
  'DRAFT',
  'ACCEPTED',
  'IN_PRODUCTION',
  'READY',
  'PICKED_UP',
  'SERVED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
];
const TYPES: FulfillmentType[] = ['PICKUP', 'DELIVERY', 'DINE_IN', 'CATERING'];
const EVENTS = Object.keys(LIFECYCLE) as LifecycleEventType[];

describe('fulfillment state machine (M3-T03, BLUEPRINT §8.3)', () => {
  it('allows exactly the arrows in the diagram, for every status × event × fulfillment type', () => {
    const allowed: string[] = [];
    for (const from of ALL_STATUSES) {
      for (const event of EVENTS) {
        for (const fulfillmentType of TYPES) {
          const r = nextStatus(event, from, { fulfillmentType, paymentStatus: 'PAID' });
          if (r.ok) allowed.push(`${from} --${event}--> ${r.to} [${fulfillmentType}]`);
        }
      }
    }
    expect(allowed).toMatchInlineSnapshot(`
      [
        "DRAFT --OrderSubmitted--> ACCEPTED [PICKUP]",
        "DRAFT --OrderSubmitted--> ACCEPTED [DELIVERY]",
        "DRAFT --OrderSubmitted--> ACCEPTED [DINE_IN]",
        "DRAFT --OrderSubmitted--> ACCEPTED [CATERING]",
        "DRAFT --OrderCancelled--> CANCELLED [PICKUP]",
        "DRAFT --OrderCancelled--> CANCELLED [DELIVERY]",
        "DRAFT --OrderCancelled--> CANCELLED [DINE_IN]",
        "DRAFT --OrderCancelled--> CANCELLED [CATERING]",
        "ACCEPTED --OrderFired--> IN_PRODUCTION [PICKUP]",
        "ACCEPTED --OrderFired--> IN_PRODUCTION [DELIVERY]",
        "ACCEPTED --OrderFired--> IN_PRODUCTION [DINE_IN]",
        "ACCEPTED --OrderFired--> IN_PRODUCTION [CATERING]",
        "ACCEPTED --OrderCancelled--> CANCELLED [PICKUP]",
        "ACCEPTED --OrderCancelled--> CANCELLED [DELIVERY]",
        "ACCEPTED --OrderCancelled--> CANCELLED [DINE_IN]",
        "ACCEPTED --OrderCancelled--> CANCELLED [CATERING]",
        "IN_PRODUCTION --OrderReady--> READY [PICKUP]",
        "IN_PRODUCTION --OrderReady--> READY [DELIVERY]",
        "IN_PRODUCTION --OrderReady--> READY [DINE_IN]",
        "IN_PRODUCTION --OrderReady--> READY [CATERING]",
        "IN_PRODUCTION --OrderCancelled--> CANCELLED [PICKUP]",
        "IN_PRODUCTION --OrderCancelled--> CANCELLED [DELIVERY]",
        "IN_PRODUCTION --OrderCancelled--> CANCELLED [DINE_IN]",
        "IN_PRODUCTION --OrderCancelled--> CANCELLED [CATERING]",
        "READY --OrderKitchenRecalled--> IN_PRODUCTION [PICKUP]",
        "READY --OrderKitchenRecalled--> IN_PRODUCTION [DELIVERY]",
        "READY --OrderKitchenRecalled--> IN_PRODUCTION [DINE_IN]",
        "READY --OrderKitchenRecalled--> IN_PRODUCTION [CATERING]",
        "READY --OrderPickedUp--> PICKED_UP [PICKUP]",
        "READY --OrderPickedUp--> PICKED_UP [CATERING]",
        "READY --OrderServed--> SERVED [DINE_IN]",
        "READY --OrderOutForDelivery--> OUT_FOR_DELIVERY [DELIVERY]",
        "READY --OrderCancelled--> CANCELLED [PICKUP]",
        "READY --OrderCancelled--> CANCELLED [DELIVERY]",
        "READY --OrderCancelled--> CANCELLED [DINE_IN]",
        "READY --OrderCancelled--> CANCELLED [CATERING]",
        "PICKED_UP --OrderCompleted--> COMPLETED [PICKUP]",
        "PICKED_UP --OrderCompleted--> COMPLETED [DELIVERY]",
        "PICKED_UP --OrderCompleted--> COMPLETED [DINE_IN]",
        "PICKED_UP --OrderCompleted--> COMPLETED [CATERING]",
        "PICKED_UP --OrderCancelledAfterSale--> CANCELLED [PICKUP]",
        "PICKED_UP --OrderCancelledAfterSale--> CANCELLED [DELIVERY]",
        "PICKED_UP --OrderCancelledAfterSale--> CANCELLED [DINE_IN]",
        "PICKED_UP --OrderCancelledAfterSale--> CANCELLED [CATERING]",
        "SERVED --OrderCompleted--> COMPLETED [PICKUP]",
        "SERVED --OrderCompleted--> COMPLETED [DELIVERY]",
        "SERVED --OrderCompleted--> COMPLETED [DINE_IN]",
        "SERVED --OrderCompleted--> COMPLETED [CATERING]",
        "SERVED --OrderCancelledAfterSale--> CANCELLED [PICKUP]",
        "SERVED --OrderCancelledAfterSale--> CANCELLED [DELIVERY]",
        "SERVED --OrderCancelledAfterSale--> CANCELLED [DINE_IN]",
        "SERVED --OrderCancelledAfterSale--> CANCELLED [CATERING]",
        "OUT_FOR_DELIVERY --OrderDelivered--> DELIVERED [DELIVERY]",
        "OUT_FOR_DELIVERY --OrderDeliveryFailed--> OUT_FOR_DELIVERY [DELIVERY]",
        "OUT_FOR_DELIVERY --OrderDeliveryRetryAuthorized--> READY [DELIVERY]",
        "OUT_FOR_DELIVERY --OrderDeliveryCancelled--> CANCELLED [DELIVERY]",
        "OUT_FOR_DELIVERY --OrderCancelledAfterSale--> CANCELLED [PICKUP]",
        "OUT_FOR_DELIVERY --OrderCancelledAfterSale--> CANCELLED [DELIVERY]",
        "OUT_FOR_DELIVERY --OrderCancelledAfterSale--> CANCELLED [DINE_IN]",
        "OUT_FOR_DELIVERY --OrderCancelledAfterSale--> CANCELLED [CATERING]",
        "DELIVERED --OrderCompleted--> COMPLETED [PICKUP]",
        "DELIVERED --OrderCompleted--> COMPLETED [DELIVERY]",
        "DELIVERED --OrderCompleted--> COMPLETED [DINE_IN]",
        "DELIVERED --OrderCompleted--> COMPLETED [CATERING]",
        "DELIVERED --OrderCancelledAfterSale--> CANCELLED [PICKUP]",
        "DELIVERED --OrderCancelledAfterSale--> CANCELLED [DELIVERY]",
        "DELIVERED --OrderCancelledAfterSale--> CANCELLED [DINE_IN]",
        "DELIVERED --OrderCancelledAfterSale--> CANCELLED [CATERING]",
        "COMPLETED --OrderCancelledAfterSale--> CANCELLED [PICKUP]",
        "COMPLETED --OrderCancelledAfterSale--> CANCELLED [DELIVERY]",
        "COMPLETED --OrderCancelledAfterSale--> CANCELLED [DINE_IN]",
        "COMPLETED --OrderCancelledAfterSale--> CANCELLED [CATERING]",
      ]
    `);
  });

  it('names why a step is refused', () => {
    expect(
      nextStatus('OrderFired', 'DRAFT', { fulfillmentType: 'PICKUP', paymentStatus: 'UNPAID' }),
    ).toMatchObject({
      ok: false,
      code: 'ILLEGAL_TRANSITION',
    });
    expect(
      nextStatus('OrderServed', 'READY', { fulfillmentType: 'PICKUP', paymentStatus: 'UNPAID' }),
    ).toMatchObject({
      ok: false,
      code: 'WRONG_FULFILLMENT_TYPE',
    });
    for (const paymentStatus of ['UNPAID', 'PARTIALLY_PAID', 'DISPUTED'] as PaymentStatus[]) {
      expect(
        nextStatus('OrderCompleted', 'PICKED_UP', { fulfillmentType: 'PICKUP', paymentStatus }),
      ).toMatchObject({
        ok: false,
        code: 'PAYMENT_REQUIRED',
      });
    }
    // M6-T09: paid and then refunded by a manager is settled too (nothing is owed).
    for (const paymentStatus of ['COMPED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as PaymentStatus[])
      expect(
        nextStatus('OrderCompleted', 'PICKED_UP', { fulfillmentType: 'PICKUP', paymentStatus }),
      ).toEqual({
        ok: true,
        to: 'COMPLETED',
      });
    // CANCELLED accepts nothing. COMPLETED accepts only a manager's cancel after the sale
    // (owner, 2026-11-22, Q-81): nothing else re-opens it.
    for (const from of ['COMPLETED', 'CANCELLED'] as const) {
      for (const event of EVENTS) {
        expect(
          nextStatus(event, from, { fulfillmentType: 'DELIVERY', paymentStatus: 'PAID' }).ok,
        ).toBe(from === 'COMPLETED' && event === 'OrderCancelledAfterSale');
      }
    }
  });

  it('walks a pickup order through the reducer and freezes the cart once it leaves the kitchen', () => {
    const drafted: OrderEventBody = {
      type: 'OrderDrafted',
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
    };
    const s0 = initialOrderState(drafted);
    expect(s0.paymentStatus).toBe('UNPAID');
    const path: OrderEventBody[] = [
      { type: 'OrderSubmitted' },
      { type: 'OrderFired' },
      {
        type: 'LineAdded',
        line: { lineId: 'b', itemId: 'soda_can', variantId: 'regular', quantity: 1, modifiers: [] },
      }, // still editable
      { type: 'OrderReady' },
      { type: 'OrderPickedUp' },
    ];
    const s = applyOrderEvents(s0, path);
    expect(s.fulfillmentStatus).toBe('PICKED_UP');
    expect(s.cart.lines).toHaveLength(2);
    for (const status of EDITABLE_STATUSES)
      expect(['DRAFT', 'ACCEPTED', 'IN_PRODUCTION', 'READY']).toContain(status);

    const edit: OrderEventBody = { type: 'LineVoided', lineId: 'b', reason: 'late' };
    expect(() => applyOrderEvent(s, edit)).toThrow(OrderEventError);
    try {
      applyOrderEvent(s, edit);
    } catch (e) {
      expect((e as OrderEventError).code).toBe('ORDER_CLOSED');
    }
    try {
      applyOrderEvent(s, { type: 'OrderCompleted' });
    } catch (e) {
      expect((e as OrderEventError).code).toBe('PAYMENT_REQUIRED');
    }
    const paid = { ...s, paymentStatus: 'PAID' as const };
    expect(applyOrderEvent(paid, { type: 'OrderCompleted' }).fulfillmentStatus).toBe('COMPLETED');
    try {
      applyOrderEvents(s0, [{ type: 'OrderSubmitted' }, { type: 'OrderServed' }]);
    } catch (e) {
      expect((e as OrderEventError).code).toBe('ILLEGAL_TRANSITION');
      expect((e as OrderEventError).eventIndex).toBe(1);
    }
  });
});
