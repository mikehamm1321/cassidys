import { expect, it } from 'vitest';
import { DailyCloseQuerySchema, DailyCloseTotalsSchema } from '../src/daily-close';

const tender = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };
const empty = {
  sales: {
    orders: 0,
    grossCents: 0,
    discountCents: 0,
    netCents: 0,
    taxCents: 0,
    feeCents: 0,
    totalCents: 0,
    averageCents: 0,
    voidedOrders: 0,
    voidedCents: 0,
    byType: [],
  },
  tenders: {
    cash: tender,
    credit: tender,
    online: tender,
    otherCard: tender,
    testCard: tender,
    shopNetCents: 0,
    shopRefundedCents: 0,
    counterCashCents: 0,
    driverCashCents: 0,
  },
  register: { movementCents: 0, bankIssuedCents: 0, handedInCents: 0, cardTipsPaidCents: 0 },
  earlierOrderChanges: {
    orders: 0,
    netCents: 0,
    taxCents: 0,
    feeCents: 0,
    totalCents: 0,
    voidedOrders: 0,
    voidedCents: 0,
  },
};
it('accepts exact integer-cent totals, including negative net movement, and no extra fields', () => {
  expect(DailyCloseTotalsSchema.parse(empty)).toEqual(empty);
  expect(
    DailyCloseTotalsSchema.safeParse({
      ...empty,
      register: { ...empty.register, movementCents: -1500 },
    }).success,
  ).toBe(true);
  for (const movementCents of [0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(
      DailyCloseTotalsSchema.safeParse({ ...empty, register: { ...empty.register, movementCents } })
        .success,
    ).toBe(false);
  expect(DailyCloseTotalsSchema.safeParse({ ...empty, countedCash: 0 }).success).toBe(false);
});
it('accepts one real business date, or lets the hub choose today', () => {
  expect(DailyCloseQuerySchema.parse({})).toEqual({});
  expect(DailyCloseQuerySchema.parse({ date: '2026-11-10' })).toEqual({ date: '2026-11-10' });
  expect(DailyCloseQuerySchema.safeParse({ date: '2026-02-30' }).success).toBe(false);
  expect(DailyCloseQuerySchema.safeParse({ date: '2026-11-10', locationId: 'other' }).success).toBe(
    false,
  );
});
