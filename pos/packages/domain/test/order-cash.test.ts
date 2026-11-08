import { expect, it } from 'vitest';
import { OrderEditEventSchema, OrderEventBodySchema } from '@cassidys/contracts';
import { applyOrderEvent, initialOrderState } from '../src/orders';
const event = {
  type: 'OrderCashCaptured' as const,
  paymentId: '00000000-0000-4000-8000-000000000001',
  amountCents: 3000,
  capturedCents: 3000,
  totalCents: 8001,
};
const state = {
  ...initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: { type: 'DELIVERY' },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
  }),
  fulfillmentStatus: 'OUT_FOR_DELIVERY' as const,
};
it('derives card payment independently of fulfillment and excludes gratuity from the order balance', () => {
  const card = { ...event, type: 'OrderCardCaptured' as const, tipCents: 3500 };
  expect(OrderEventBodySchema.safeParse(card).success).toBe(true);
  expect(OrderEditEventSchema.safeParse(card).success).toBe(false);
  expect(applyOrderEvent({ ...state, fulfillmentStatus: 'READY' }, card)).toMatchObject({
    paymentStatus: 'PARTIALLY_PAID',
    fulfillmentStatus: 'READY',
  });
  expect(applyOrderEvent(state, { ...card, amountCents: 8001, capturedCents: 8001 })).toMatchObject(
    { paymentStatus: 'PAID' },
  );
  expect(OrderEventBodySchema.safeParse({ ...card, tipCents: -1 }).success).toBe(false);
});
it('derives partial and full payment from an internal capture event without changing fulfillment', () => {
  expect(OrderEventBodySchema.safeParse(event).success).toBe(true);
  expect(OrderEditEventSchema.safeParse(event).success).toBe(false);
  const partial = applyOrderEvent(state, event);
  expect(partial).toMatchObject({
    paymentStatus: 'PARTIALLY_PAID',
    fulfillmentStatus: 'OUT_FOR_DELIVERY',
  });
  expect(
    applyOrderEvent(
      { ...partial, fulfillmentStatus: 'DELIVERED' },
      { ...event, amountCents: 5001, capturedCents: 8001 },
    ),
  ).toMatchObject({ paymentStatus: 'PAID', fulfillmentStatus: 'DELIVERED' });
  expect(state.paymentStatus).toBe('UNPAID');
});
it('rejects invalid capture totals and closed or already-paid states', () => {
  for (const invalid of [
    { ...event, amountCents: 0 },
    { ...event, capturedCents: 8002 },
    { ...event, amountCents: 4000 },
    { ...event, totalCents: 1.5 },
  ])
    expect(OrderEventBodySchema.safeParse(invalid).success).toBe(false);
  for (const fulfillmentStatus of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const)
    expect(() => applyOrderEvent({ ...state, fulfillmentStatus }, event)).toThrow();
  expect(() => applyOrderEvent({ ...state, paymentStatus: 'PAID' }, event)).toThrow();
});
