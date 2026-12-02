import { expect, it } from 'vitest';
import { OrderEditEventSchema, OrderEventBodySchema } from '@cassidys/contracts';
import { applyOrderEvent, initialOrderState, nextStatus } from '../src/orders';

/** M6-T09: a confirmed card refund changes payment status only, in any fulfillment state. */
const refund = {
  type: 'OrderCardRefunded' as const,
  refundId: '00000000-0000-4000-8000-000000000011',
  paymentId: '00000000-0000-4000-8000-000000000001',
  amountCents: 500,
  refundedCents: 500,
  capturedCents: 2189,
};
const paid = {
  ...initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
  }),
  fulfillmentStatus: 'READY' as const,
  paymentStatus: 'PAID' as const,
};

it('is an internal payment event, not an edit', () => {
  expect(OrderEventBodySchema.safeParse(refund).success).toBe(true);
  expect(OrderEditEventSchema.safeParse(refund).success).toBe(false);
  for (const invalid of [
    { ...refund, amountCents: 0 },
    { ...refund, refundedCents: 400 },
    { ...refund, refundedCents: 2190 },
    { ...refund, capturedCents: 0 },
    { ...refund, amountCents: 1.5 },
  ])
    expect(OrderEventBodySchema.safeParse(invalid).success).toBe(false);
});

it('derives partly refunded, then refunded, without touching fulfillment', () => {
  const partly = applyOrderEvent(paid, refund);
  expect(partly).toMatchObject({ paymentStatus: 'PARTIALLY_REFUNDED', fulfillmentStatus: 'READY' });
  const all = applyOrderEvent(partly, { ...refund, amountCents: 1689, refundedCents: 2189 });
  expect(all).toMatchObject({ paymentStatus: 'REFUNDED', fulfillmentStatus: 'READY' });
  // A refund lands on cancelled and completed orders too: that is where most of them go.
  for (const fulfillmentStatus of ['CANCELLED', 'COMPLETED', 'PICKED_UP'] as const)
    expect(applyOrderEvent({ ...paid, fulfillmentStatus }, refund).paymentStatus).toBe(
      'PARTIALLY_REFUNDED',
    );
});

it('refuses a refund on an order that was not paid, or has nothing left', () => {
  for (const paymentStatus of ['UNPAID', 'PARTIALLY_PAID', 'COMPED', 'REFUNDED'] as const)
    expect(() => applyOrderEvent({ ...paid, paymentStatus }, refund)).toThrow();
  expect(() => applyOrderEvent({ ...paid, fulfillmentStatus: 'DRAFT' }, refund)).toThrow();
});

it('lets a refunded order complete: the refund was a manager decision, not an open balance', () => {
  for (const paymentStatus of ['PARTIALLY_REFUNDED', 'REFUNDED'] as const)
    expect(
      nextStatus('OrderCompleted', 'PICKED_UP', { fulfillmentType: 'PICKUP', paymentStatus }),
    ).toEqual({ ok: true, to: 'COMPLETED' });
});
