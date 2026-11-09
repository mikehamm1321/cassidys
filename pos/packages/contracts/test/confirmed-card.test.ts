import { expect, it } from 'vitest';
import { ConfirmedCardCaptureSchema } from '../src/confirmed-card';
import { CashCommandSchema } from '../src/cash';
const fact = {
  status: 'CAPTURED',
  orderId: '00000000-0000-4000-8000-000000000001',
  expectedRevision: 1,
  providerAccountId: 'synthetic-account',
  providerRef: 'synthetic-capture',
  amountCents: 10000,
  tipCents: 3500,
  capturedAt: '2026-11-08T20:00:00Z',
};
it('accepts only a strict confirmed capture fact and keeps it outside public cash commands', () => {
  expect(ConfirmedCardCaptureSchema.parse(fact)).toEqual(fact);
  expect(CashCommandSchema.safeParse({ ...fact, type: 'RECORD_CARD_CAPTURE' }).success).toBe(false);
  for (const invalid of [
    { ...fact, status: 'AUTHORIZED' },
    { ...fact, tipCents: -1 },
    { ...fact, amountCents: 0 },
    { ...fact, tipCents: 0.5 },
    { ...fact, providerRef: '' },
    { ...fact, cardNumber: 'not-allowed' },
  ])
    expect(ConfirmedCardCaptureSchema.safeParse(invalid).success).toBe(false);
});

it('accepts an explicit processor/environment scope without rewriting legacy facts', () => {
  const scoped = { ...fact, providerScope: { provider: 'stripe', environment: 'TEST' } };
  expect(ConfirmedCardCaptureSchema.parse(scoped)).toEqual(scoped);
  expect(ConfirmedCardCaptureSchema.parse(fact)).not.toHaveProperty('providerScope');
  expect(CashCommandSchema.safeParse({ ...scoped, type: 'RECORD_CARD_CAPTURE' }).success).toBe(
    false,
  );
});

it('rejects incomplete, ambiguous or extra provider scope fields', () => {
  for (const providerScope of [
    null,
    {},
    { provider: 'stripe' },
    { environment: 'TEST' },
    { provider: 'stripe', environment: 'test' },
    { provider: ' stripe', environment: 'TEST' },
    { provider: 'stripe\n', environment: 'TEST' },
    { provider: 'Stripe', environment: 'TEST' },
    { provider: '', environment: 'TEST' },
    { provider: 's'.repeat(65), environment: 'TEST' },
    { provider: 'stripe', environment: 'TEST', accountId: 'other' },
  ])
    expect(ConfirmedCardCaptureSchema.safeParse({ ...fact, providerScope }).success).toBe(false);
});
