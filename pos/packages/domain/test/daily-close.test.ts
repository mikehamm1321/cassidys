import { describe, expect, it } from 'vitest';
import { dailyCloseTotals, type CloseSale, type CloseReceipt } from '../src/reports/daily-close';

const sale = (over: Partial<CloseSale> = {}): CloseSale => ({
  status: 'COMPLETED',
  type: 'PICKUP',
  grossCents: 2000,
  discountCents: 100,
  taxCents: 171,
  feeCents: 200,
  totalCents: 2271,
  ...over,
});
const receipt = (over: Partial<CloseReceipt> = {}): CloseReceipt => ({
  tender: 'cash',
  amountCents: 2271,
  tipCents: 0,
  returnedCents: 0,
  driver: false,
  ...over,
});

describe('daily close totals (M6-T12a)', () => {
  it('adds hub-priced sales, keeping drafts and voids out and rounding the average half up', () => {
    const r = dailyCloseTotals(
      [
        sale(),
        sale({
          type: 'DELIVERY',
          grossCents: 1001,
          discountCents: 0,
          taxCents: 90,
          feeCents: 0,
          totalCents: 1091,
        }),
        sale({ status: 'DRAFT' }),
        sale({ status: 'CANCELLED', totalCents: 500 }),
      ],
      [],
      [],
    );
    expect(r.sales).toEqual({
      orders: 2,
      grossCents: 3001,
      discountCents: 100,
      netCents: 2901,
      taxCents: 261,
      feeCents: 200,
      totalCents: 3362,
      averageCents: 1451,
      voidedOrders: 1,
      voidedCents: 500,
      byType: [
        { type: 'DELIVERY', orders: 1 },
        { type: 'PICKUP', orders: 1 },
      ],
    });
  });

  it('separates Cash, Credit, Online, other cards and TEST receipts, including tips', () => {
    const r = dailyCloseTotals(
      [],
      [
        receipt(),
        receipt({ tender: 'credit', amountCents: 1091 }),
        receipt({ tender: 'online', amountCents: 3000, tipCents: 500 }),
        receipt({ tender: 'otherCard', amountCents: 700 }),
        receipt({ tender: 'testCard', amountCents: 9999, tipCents: 111 }),
      ],
      [],
    );
    expect(r.tenders.cash).toEqual({
      receivedCents: 2271,
      refundedCents: 0,
      netCents: 2271,
      tipCents: 0,
    });
    expect(r.tenders.credit.netCents).toBe(1091);
    expect(r.tenders.online.netCents).toBe(3500);
    expect(r.tenders.otherCard.netCents).toBe(700);
    expect(r.tenders.testCard.netCents).toBe(10110);
    expect(r.tenders.shopNetCents).toBe(7562);
  });

  it('wrong-button undos are corrections; money handed back is a refund', () => {
    const r = dailyCloseTotals(
      [],
      [
        receipt({ amountCents: 1000 }),
        receipt({ amountCents: -1000 }),
        receipt({ tender: 'credit', amountCents: 1000 }),
        receipt({ amountCents: 2000 }),
        receipt({ amountCents: -2000, returnedCents: 2000 }),
        receipt({ tender: 'testCard', amountCents: -900, returnedCents: 900 }),
      ],
      [],
    );
    expect(r.tenders.cash).toEqual({
      receivedCents: 2000,
      refundedCents: 2000,
      netCents: 0,
      tipCents: 0,
    });
    expect(r.tenders.credit.netCents).toBe(1000);
    expect(r.tenders.shopRefundedCents).toBe(2000);
    expect(r.tenders.testCard.refundedCents).toBe(900);
  });

  it('driver collections count once; banks, hand-ins and tip payouts only affect register movement', () => {
    const r = dailyCloseTotals(
      [],
      [receipt({ amountCents: 1200 }), receipt({ amountCents: 3000, driver: true })],
      [
        { source: 'COUNTER_CASH_RECORDED', deltaCents: 1200 },
        { source: 'BANK_ISSUED', deltaCents: -2000 },
        { source: 'CASH_HANDED_IN', deltaCents: 5000 },
        { source: 'CARD_TIP_PAID', deltaCents: -400 },
      ],
    );
    expect(r.tenders.cash.netCents).toBe(4200);
    expect(r.tenders.counterCashCents).toBe(1200);
    expect(r.tenders.driverCashCents).toBe(3000);
    expect(r.register).toEqual({
      movementCents: 3800,
      bankIssuedCents: 2000,
      handedInCents: 5000,
      cardTipsPaidCents: 400,
    });
  });

  it('returns zero for an empty day and refuses unsafe amounts or overflow', () => {
    expect(dailyCloseTotals([], [], []).sales.averageCents).toBe(0);
    expect(() => dailyCloseTotals([], [receipt({ amountCents: 1.5 })], [])).toThrow();
    expect(() =>
      dailyCloseTotals([], [receipt({ amountCents: Number.MAX_SAFE_INTEGER }), receipt()], []),
    ).toThrow();
    expect(() =>
      dailyCloseTotals([sale({ grossCents: Number.MAX_SAFE_INTEGER }), sale()], [], []),
    ).toThrow();
  });
  it('reports later cancellations and repricing as signed changes without rewriting original sales', () => {
    const r = dailyCloseTotals(
      [],
      [],
      [],
      [
        { before: sale(), after: sale({ status: 'CANCELLED' }) },
        { before: sale(), after: sale({ grossCents: 2300, taxCents: 198, totalCents: 2598 }) },
        { before: sale({ status: 'READY' }), after: sale() },
      ],
    );
    expect(r.sales.orders).toBe(0);
    expect(r.earlierOrderChanges).toEqual({
      orders: 2,
      netCents: -1600,
      taxCents: -144,
      feeCents: -200,
      totalCents: -1944,
      voidedOrders: 1,
      voidedCents: 2271,
    });
  });
});
