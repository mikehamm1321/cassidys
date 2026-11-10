import { expect, it } from 'vitest';
import { applyOrderEvent, initialOrderState } from '../src/orders';

const completed = {
  ...initialOrderState({
    type: 'OrderDrafted',
    channel: 'COUNTER',
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
  }),
  fulfillmentStatus: 'COMPLETED' as const,
  paymentStatus: 'PAID' as const,
};
const event = {
  type: 'OrderTenderCorrected' as const,
  paymentId: '00000000-0000-4000-8000-000000000001',
  correctionId: '00000000-0000-4000-8000-000000000002',
  from: 'CASH' as const,
  to: 'CREDIT' as const,
  amountCents: 2189,
};
it('corrects a completed counter payment without changing food, fulfillment or how much is paid', () => {
  expect(applyOrderEvent(completed, event)).toEqual(completed);
  expect(applyOrderEvent(completed, { ...event, from: 'CREDIT', to: 'CASH' })).toEqual(completed);
});
it('refuses correction events for an open, unpaid, refunded or driver order', () => {
  for (const paymentStatus of [
    'UNPAID',
    'PARTIALLY_PAID',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
    'COMPED',
  ] as const)
    expect(() => applyOrderEvent({ ...completed, paymentStatus }, event)).toThrow();
  for (const fulfillmentStatus of ['DRAFT', 'READY', 'CANCELLED'] as const)
    expect(() => applyOrderEvent({ ...completed, fulfillmentStatus }, event)).toThrow();
  expect(() =>
    applyOrderEvent({ ...completed, fulfillment: { type: 'DELIVERY' } }, event),
  ).toThrow();
});
