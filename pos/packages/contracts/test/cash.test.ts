import { expect, it } from 'vitest';
import { CashCommandSchema } from '../src/cash';
const id = '00000000-0000-4000-8000-000000000001';
it('requires actual integer cents, review versions and strict cash command bodies', () => {
  expect(
    CashCommandSchema.parse({
      type: 'CREATE_DRAWER',
      drawerId: id,
      name: 'Front register',
      openingCents: 0,
    }),
  ).toMatchObject({ openingCents: 0 });
  const issue = {
    type: 'ISSUE_BANK',
    drawerId: id,
    shiftId: id,
    expectedVersion: 0,
    amountCents: 2000,
    reason: 'Starting bank',
  };
  expect(CashCommandSchema.parse(issue)).toEqual(issue);
  for (const amountCents of [0, -1, 2.005, NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(CashCommandSchema.safeParse({ ...issue, amountCents }).success).toBe(false);
  expect(CashCommandSchema.safeParse({ ...issue, reason: ' ' }).success).toBe(false);
  expect(CashCommandSchema.safeParse({ ...issue, expectedVersion: -1 }).success).toBe(false);
  expect(CashCommandSchema.safeParse({ ...issue, cardNumber: 'not-allowed' }).success).toBe(false);
  expect(
    CashCommandSchema.parse({
      type: 'DECLARE_CASH_TIPS',
      shiftId: id,
      expectedVersion: 1,
      amountCents: 0,
    }),
  ).toMatchObject({ amountCents: 0 });
});
