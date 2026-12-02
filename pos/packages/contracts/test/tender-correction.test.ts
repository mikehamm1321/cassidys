import { expect, it } from 'vitest';
import {
  CorrectTenderRequestSchema,
  OrderTenderCorrectedSchema,
  TenderCorrectionListQuerySchema,
} from '../src/tender-correction';
import { OrderEditEventSchema, OrderEventBodySchema } from '../src/order';

const paymentId = '00000000-0000-4000-8000-000000000001';
const orderId = '00000000-0000-4000-8000-000000000002';
const request = {
  paymentId,
  orderId,
  expectedRevision: 4,
  tender: 'CREDIT',
  reason: 'Cash button pressed for a card slip',
};
it('validates dated receipt lookup and a bounded cursor without accepting arbitrary limits or locations', () => {
  expect(TenderCorrectionListQuerySchema.parse({ date: '2026-11-10', after: paymentId })).toEqual({
    date: '2026-11-10',
    after: paymentId,
  });
  for (const query of [
    { date: '2026-02-30' },
    { after: 'bad' },
    { limit: 10000 },
    { locationId: orderId },
  ])
    expect(TenderCorrectionListQuerySchema.safeParse(query).success).toBe(false);
});
it('requires the payment, reviewed revision, new tender and a real reason; accepts no charge amount', () => {
  expect(CorrectTenderRequestSchema.parse(request)).toEqual(request);
  for (const extra of [
    { reason: ' ' },
    { expectedRevision: 0 },
    { tender: 'ONLINE' },
    { amountCents: 100 },
  ])
    expect(CorrectTenderRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
});
it('uses an internal event with different old/new tenders and safe positive integer cents', () => {
  const event = {
    type: 'OrderTenderCorrected',
    paymentId,
    correctionId: orderId,
    from: 'CASH',
    to: 'CREDIT',
    amountCents: 2189,
  };
  expect(OrderTenderCorrectedSchema.parse(event)).toEqual(event);
  expect(OrderEventBodySchema.safeParse(event).success).toBe(true);
  expect(OrderEditEventSchema.safeParse(event).success).toBe(false);
  for (const change of [
    { to: 'CASH' },
    { amountCents: 0 },
    { amountCents: 1.1 },
    { amountCents: Number.MAX_SAFE_INTEGER + 1 },
  ])
    expect(OrderTenderCorrectedSchema.safeParse({ ...event, ...change }).success).toBe(false);
});
