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
  /**
   * ADR-0019, hand-worked. Six orders on one day:
   *  A $20.00 whole by credit; B $30.00 = $10.00 credit + $20.00 cash;
   *  C $40.00 = $15.00 credit + $25.00 Credit; D $25.00 by credit, undone (wrong button);
   *  E $15.00 by credit, cancelled, credit put back (undo, money returned);
   *  F $50.00 = $20.00 credit + $30.00 cash, $10.00 of the cash refunded.
   */
  it('counts payments by customer credit on their own line, outside the takings', () => {
    const credit = (amountCents: number, returnedCents = 0) =>
      receipt({ tender: 'customerCredit', amountCents, returnedCents });
    const r = dailyCloseTotals(
      [],
      [
        credit(2000), // A
        credit(1000), // B
        receipt({ amountCents: 2000 }),
        credit(1500), // C
        receipt({ tender: 'credit', amountCents: 2500 }),
        credit(2500), // D
        credit(-2500),
        credit(1500), // E
        credit(-1500, 1500),
        credit(2000), // F
        receipt({ amountCents: 3000 }),
        receipt({ amountCents: -1000, returnedCents: 1000 }),
      ],
      [{ source: 'COUNTER_CASH_RECORDED', deltaCents: 4000 }],
    );
    // Credit spent: 2000 + 1000 + 1500 + 2500 − 2500 (wrong button) + 1500 + 2000 = 8000;
    // put back on a file as money given back: 1500 (E); net 6500.
    expect(r.tenders.customerCredit).toEqual({
      receivedCents: 8000,
      refundedCents: 1500,
      netCents: 6500,
      tipCents: 0,
    });
    // Cash 2000 + 3000 − 1000 = 4000 (1000 handed back); Credit 2500.
    expect(r.tenders.cash).toEqual({
      receivedCents: 5000,
      refundedCents: 1000,
      netCents: 4000,
      tipCents: 0,
    });
    expect(r.tenders.credit).toEqual({
      receivedCents: 2500,
      refundedCents: 0,
      netCents: 2500,
      tipCents: 0,
    });
    for (const line of [r.tenders.online, r.tenders.otherCard, r.tenders.testCard])
      expect(line).toEqual({ receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 });
    // The takings: cash + Credit + online + other cards = 4000 + 2500 = 6500; no credit in it.
    expect(r.tenders.shopNetCents).toBe(6500);
    // Money handed back: the cash refund only, never the credit put back.
    expect(r.tenders.shopRefundedCents).toBe(1000);
    expect(r.tenders.counterCashCents).toBe(4000);
    expect(r.tenders.driverCashCents).toBe(0);
    // What the day's orders were paid = cash + Credit + online + other card + customer credit:
    // A 2000 + B 3000 + C 4000 + D 0 + E 0 + F 4000 = 13000.
    const t = r.tenders;
    expect(
      t.cash.netCents +
        t.credit.netCents +
        t.online.netCents +
        t.otherCard.netCents +
        t.customerCredit.netCents,
    ).toBe(13_000);
    expect(t.shopNetCents + t.customerCredit.netCents).toBe(13_000);
    expect(r.register.movementCents).toBe(4000);
  });

  it('an empty day has a zero customer credit line', () => {
    expect(dailyCloseTotals([], [], []).tenders.customerCredit).toEqual({
      receivedCents: 0,
      refundedCents: 0,
      netCents: 0,
      tipCents: 0,
    });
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
