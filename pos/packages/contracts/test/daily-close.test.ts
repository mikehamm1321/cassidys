import { describe, expect, it } from 'vitest';
import { DailyCloseQuerySchema, DailyCloseTotalsSchema } from '../src/daily-close';
import { OperationsTenderSchema } from '../src/report-operations';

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
  // ADR-0019: the parse adds the customer credit line (zeros) when a report has none.
  expect(DailyCloseTotalsSchema.parse(empty)).toEqual({
    ...empty,
    tenders: { ...empty.tenders, customerCredit: tender },
  });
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

// ADR-0019: payments by a customer's credit have their own line, outside the shop's takings.
describe('the customer credit line (ADR-0019)', () => {
  const spent = { receivedCents: 8000, refundedCents: 1500, netCents: 6500, tipCents: 0 };
  const withCredit = { ...empty, tenders: { ...empty.tenders, customerCredit: spent } };

  it('is kept exactly as given', () => {
    expect(DailyCloseTotalsSchema.parse(withCredit)).toEqual(withCredit);
  });

  it('a close saved before the line existed still parses, and reads it as zero', () => {
    const saved = DailyCloseTotalsSchema.parse(empty);
    expect(saved.tenders.customerCredit).toEqual(tender);
    // A fresh zero each time: one parse cannot change another's.
    saved.tenders.customerCredit.netCents = 5;
    expect(DailyCloseTotalsSchema.parse(empty).tenders.customerCredit).toEqual(tender);
  });

  it('holds whole cents only, with exactly the shape of the other lines', () => {
    const credit = (customerCredit: unknown) => ({
      ...empty,
      tenders: { ...empty.tenders, customerCredit },
    });
    for (const netCents of [0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(DailyCloseTotalsSchema.safeParse(credit({ ...spent, netCents })).success).toBe(false);
    expect(DailyCloseTotalsSchema.safeParse(credit({ ...spent, cashCents: 0 })).success).toBe(
      false,
    );
    expect(DailyCloseTotalsSchema.safeParse(credit({ netCents: 0 })).success).toBe(false);
    expect(DailyCloseTotalsSchema.safeParse(credit(null)).success).toBe(false);
  });

  it('the operations report has its own tender for it, after Online, never a card', () => {
    expect(OperationsTenderSchema.options).toEqual([
      'CASH',
      'CREDIT',
      'ONLINE',
      'CUSTOMER_CREDIT',
      'CARD_READER',
    ]);
  });
});
