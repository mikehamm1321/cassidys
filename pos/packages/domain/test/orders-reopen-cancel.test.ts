import { describe, expect, it } from 'vitest';
import type { FulfillmentStatus } from '@cassidys/contracts';
import { AFTER_SALE_STATUSES } from '@cassidys/contracts';
import {
  LIFECYCLE,
  OrderEventError,
  applyOrderEvent,
  initialOrderState,
  nextStatus,
  type OrderState,
} from '../src/orders/index';

/**
 * Q-81 (owner, 2026-11-22): an order that has left the shop, or is completed, can be re-opened
 * and cancelled by a manager. Its own event, never the cancel-before-make one.
 */
const event = (from: (typeof AFTER_SALE_STATUSES)[number]) =>
  ({ type: 'OrderCancelledAfterSale', reason: 'Wrong address', from, approvedBy: 'm1' }) as const;

function at(status: FulfillmentStatus, paymentStatus: OrderState['paymentStatus']): OrderState {
  const s = initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: {
      type: status === 'OUT_FOR_DELIVERY' || status === 'DELIVERED' ? 'DELIVERY' : 'PICKUP',
    },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
  });
  return { ...s, fulfillmentStatus: status, paymentStatus };
}

describe('cancel after the sale (Q-81)', () => {
  it('goes to CANCELLED from each status after the food left, whatever the payment', () => {
    for (const from of AFTER_SALE_STATUSES)
      for (const pay of ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'COMPED'] as const) {
        const type = from === 'OUT_FOR_DELIVERY' || from === 'DELIVERED' ? 'DELIVERY' : 'PICKUP';
        expect(
          nextStatus('OrderCancelledAfterSale', from, {
            fulfillmentType: type,
            paymentStatus: pay,
          }),
        ).toEqual({ ok: true, to: 'CANCELLED' });
        expect(applyOrderEvent(at(from, pay), event(from)).fulfillmentStatus).toBe('CANCELLED');
      }
  });

  it('is refused before the food left (that is the ordinary cancel) and once cancelled', () => {
    for (const from of ['DRAFT', 'ACCEPTED', 'IN_PRODUCTION', 'READY', 'CANCELLED'] as const)
      expect(() => applyOrderEvent(at(from, 'UNPAID'), event('COMPLETED'))).toThrow(
        OrderEventError,
      );
    // The ordinary cancel still stops at READY.
    expect(LIFECYCLE.OrderCancelled.from).toEqual(['DRAFT', 'ACCEPTED', 'IN_PRODUCTION', 'READY']);
  });

  it('a paid order cancelled after the sale can then have its payment undone', () => {
    const cancelled = applyOrderEvent(at('COMPLETED', 'PAID'), event('COMPLETED'));
    const undone = applyOrderEvent(cancelled, {
      type: 'OrderPaymentReversed',
      paymentId: '00000000-0000-4000-8000-000000000001',
      reversalId: '00000000-0000-4000-8000-000000000002',
      amountCents: 2189,
      capturedCents: 0,
      totalCents: 2189,
    });
    expect(undone).toMatchObject({ fulfillmentStatus: 'CANCELLED', paymentStatus: 'UNPAID' });
  });
});
