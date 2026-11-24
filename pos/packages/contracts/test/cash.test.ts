import { expect, it } from 'vitest';
import { CashCommandSchema } from '../src/cash';
const id = '00000000-0000-4000-8000-000000000001';
it('validates payout allocations and canonical UUID identities without exposing an earned-tip command', () => {
  const uuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const command = {
    type: 'PAY_CARD_TIPS',
    shiftId: uuid.toUpperCase(),
    expectedVersion: 1,
    drawerId: uuid.toUpperCase(),
    allocations: [{ tipEntryId: uuid.toUpperCase(), amountCents: 1000 }],
  };
  expect(CashCommandSchema.parse(command)).toMatchObject({
    shiftId: uuid,
    drawerId: uuid,
    allocations: [{ tipEntryId: uuid, amountCents: 1000 }],
  });
  for (const allocations of [
    [],
    [{ tipEntryId: uuid, amountCents: 0 }],
    [{ tipEntryId: uuid, amountCents: 1.1 }],
    [
      { tipEntryId: uuid, amountCents: 1 },
      { tipEntryId: uuid.toUpperCase(), amountCents: 1 },
    ],
  ])
    expect(CashCommandSchema.safeParse({ ...command, allocations }).success).toBe(false);
  expect(
    CashCommandSchema.safeParse({ type: 'CARD_TIP_EARNED', shiftId: uuid, amountCents: 1000 })
      .success,
  ).toBe(false);
  expect(
    CashCommandSchema.parse({
      type: 'SETTLE',
      shiftId: uuid.toUpperCase(),
      expectedVersion: 1,
      expectedBalanceCents: 0,
      receiptsReceived: true,
      allCashReceived: true,
    }),
  ).toMatchObject({ shiftId: uuid });
});
it('requires explicit receipt and cash handoff confirmation before settlement', () => {
  const command = {
    type: 'SETTLE',
    shiftId: id,
    expectedVersion: 2,
    expectedBalanceCents: 500,
    receiptsReceived: true,
    allCashReceived: true,
    varianceReason: 'Manager accepted shortage',
  };
  expect(CashCommandSchema.safeParse(command).success).toBe(true);
  for (const invalid of [
    { ...command, receiptsReceived: false },
    { ...command, allCashReceived: false },
    { ...command, varianceReason: '' },
    { ...command, expectedBalanceCents: 0.1 },
  ])
    expect(CashCommandSchema.safeParse(invalid).success).toBe(false);
  expect(
    CashCommandSchema.safeParse({ ...command, expectedBalanceCents: 0, varianceReason: undefined })
      .success,
  ).toBe(true);
});
it('accepts cash collection intent, requiring tender, current order and cash versions', () => {
  const command = {
    type: 'CAPTURE_CASH',
    shiftId: id,
    expectedVersion: 0,
    orderId: id,
    expectedRevision: 2,
    amountCents: 3000,
    tenderedCents: 5000,
  };
  expect(CashCommandSchema.safeParse(command).success).toBe(true);
  for (const invalid of [
    { ...command, amountCents: 0 },
    { ...command, tenderedCents: 2999 },
    { ...command, expectedRevision: 0 },
    { ...command, paymentStatus: 'PAID' },
  ])
    expect(CashCommandSchema.safeParse(invalid).success).toBe(false);
});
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
  for (const amountCents of [-1, 2.005, NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(CashCommandSchema.safeParse({ ...issue, amountCents }).success).toBe(false);
  // Q-82 (owner, 2026-11-22): a $0 bank is a real answer; a $0 hand-in is not.
  expect(CashCommandSchema.parse({ ...issue, amountCents: 0 })).toMatchObject({ amountCents: 0 });
  expect(CashCommandSchema.safeParse({ ...issue, type: 'HAND_IN', amountCents: 0 }).success).toBe(
    false,
  );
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
