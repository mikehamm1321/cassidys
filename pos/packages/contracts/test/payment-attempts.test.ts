import { expect, it } from 'vitest';
import { PaymentReservationSchema, CancelledAttemptProofSchema } from '../src/payment-attempts';
const id = '00000000-0000-4000-8000-000000000001';
const binding = {
  provider: 'stripe',
  environment: 'TEST',
  accountId: 'synthetic',
  terminalLocationId: 'synthetic',
  readerId: 'synthetic',
};
const intent = {
  attemptId: id,
  orderId: id,
  expectedRevision: 1,
  baseCents: 1000,
  tipCents: 50,
  currency: 'usd',
  captureMode: 'MANUAL',
  binding,
};
it('accepts only safe integer-cent reservations with a complete explicit processor binding', () => {
  expect(PaymentReservationSchema.parse(intent)).toEqual(intent);
  for (const invalid of [
    { ...intent, baseCents: 0 },
    { ...intent, baseCents: 1.5 },
    { ...intent, tipCents: -1 },
    { ...intent, baseCents: Number.MAX_SAFE_INTEGER, tipCents: 1 },
    { ...intent, currency: 'eur' },
    { ...intent, binding: { ...binding, readerId: '' } },
    { ...intent, binding: { ...binding, key: 'not-permitted' } },
    { ...intent, cardNumber: 'not-permitted' },
    { ...intent, expectedRevision: 0 },
  ])
    expect(PaymentReservationSchema.safeParse(invalid).success).toBe(false);
});
it('does not accept reader cancellation, uncertainty or capture as proof to release a reservation', () => {
  const proof = { binding, reference: 'synthetic-intent', state: 'CANCELLED' };
  expect(CancelledAttemptProofSchema.parse(proof)).toEqual(proof);
  for (const state of ['UNKNOWN', 'CAPTURED', 'AUTHORIZED', 'READER_CANCELLED'])
    expect(CancelledAttemptProofSchema.safeParse({ ...proof, state }).success).toBe(false);
});
