import { expect, it } from 'vitest';
import { OrderEditEventSchema, OrderEventBodySchema, RefundTenderRequestSchema } from '../src';

const ids = {
  orderId: '00000000-0000-4000-8000-000000000001',
  paymentId: '00000000-0000-4000-8000-000000000002',
};
it('accepts integer cents and a reason, never payment details or client-selected refund tender', () => {
  const request = { ...ids, expectedRevision: 3, amountCents: 500, reason: 'Cold pizza' };
  expect(RefundTenderRequestSchema.parse(request)).toEqual(request);
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(RefundTenderRequestSchema.safeParse({ ...request, amountCents: invalid }).success).toBe(
      false,
    );
  expect(RefundTenderRequestSchema.safeParse({ ...request, reason: ' ' }).success).toBe(false);
  expect(RefundTenderRequestSchema.safeParse({ ...request, tender: 'CASH' }).success).toBe(false);
  expect(
    RefundTenderRequestSchema.safeParse({ ...request, cardNumber: 'not accepted' }).success,
  ).toBe(false);
});
it('keeps refund events internal and bounds the cumulative returned amount', () => {
  const event = {
    type: 'OrderTenderRefunded',
    paymentId: ids.paymentId,
    refundId: ids.orderId,
    amountCents: 500,
    refundedCents: 500,
    capturedCents: 2189,
  };
  expect(OrderEventBodySchema.safeParse(event).success).toBe(true);
  expect(OrderEditEventSchema.safeParse(event).success).toBe(false);
  for (const refundedCents of [499, 2190])
    expect(OrderEventBodySchema.safeParse({ ...event, refundedCents }).success).toBe(false);
});
