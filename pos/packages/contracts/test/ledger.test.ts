import { expect, it } from 'vitest';
import { LedgerPostSchema } from '../src/ledger';
const id = '00000000-0000-4000-8000-000000000001';
const posting = () => ({
  sourceType: 'DRAWER_OPEN',
  sourceId: id,
  reason: 'Opening counted cash',
  postings: [
    { account: { kind: 'DRAWER_CASH', drawerId: id }, deltaCents: 20000 },
    { account: { kind: 'OPENING_EQUITY' }, deltaCents: -20000 },
  ],
});
it('requires a balanced, exact-cent journal with distinct scoped accounts', () => {
  expect(LedgerPostSchema.parse(posting()).postings).toHaveLength(2);
  const raw = posting();
  for (const amount of [0, 1.5, 20001, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(
      LedgerPostSchema.safeParse({
        ...raw,
        postings: [{ ...raw.postings[0], deltaCents: amount }, raw.postings[1]],
      }).success,
    ).toBe(false);
  }
  expect(LedgerPostSchema.safeParse({ ...raw, postings: raw.postings.slice(0, 1) }).success).toBe(
    false,
  );
  expect(
    LedgerPostSchema.safeParse({
      ...raw,
      postings: [raw.postings[0], { ...raw.postings[0], deltaCents: -20000 }],
    }).success,
  ).toBe(false);
});
it('rejects missing account dimensions, unknown fields and blank reasons', () => {
  for (const account of [
    { kind: 'DRAWER_CASH' },
    { kind: 'DRIVER_CASH' },
    { kind: 'OPENING_EQUITY', drawerId: id },
    { kind: 'CARD_NUMBER', number: 'forbidden' },
  ])
    expect(
      LedgerPostSchema.safeParse({
        ...posting(),
        postings: [{ account, deltaCents: 20000 }, posting().postings[1]],
      }).success,
    ).toBe(false);
  expect(LedgerPostSchema.safeParse({ ...posting(), reason: ' ' }).success).toBe(false);
  expect(LedgerPostSchema.safeParse({ ...posting(), captured: true }).success).toBe(false);
});
