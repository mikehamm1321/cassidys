import { describe, expect, it } from 'vitest';
import { tipsByEmployee, TipsDisagreeError, type TipsDayInput } from '../src/reports/tips';

/**
 * M6-T12d hand-computed fixtures. Each day's arithmetic was done on paper first and is
 * written next to it. Amounts are cents. Ana and Ben are drivers.
 */
const ANA = '00000000-0000-4000-8000-00000000000a',
  BEN = '00000000-0000-4000-8000-00000000000b';
const employees = [
  { id: BEN, displayName: 'Ben' },
  { id: ANA, displayName: 'Ana' },
];
const day = (over: Partial<TipsDayInput>): TipsDayInput => ({
  employees,
  captures: [],
  declarations: [],
  payouts: [],
  balances: [],
  close: { tipCents: 0, cardTipsPaidCents: 0 },
  ledgerOwedCents: 0,
  ...over,
});
const zero = {
  cashTipsDeclaredCents: 0,
  cardTipsCents: 0,
  tipsCents: 0,
  cardTipsPaidCents: 0,
  cardTipsOwedCents: 0,
};

describe('tips by employee fixtures (M6-T12d)', () => {
  it('day 1, 2026-11-01: no tips at all', () => {
    expect(tipsByEmployee(day({}))).toEqual({
      employees: [],
      unassignedCardTipsCents: 0,
      totals: zero,
    });
  });

  it('day 2, 2026-11-02: one driver, two card tips and declared cash tips', () => {
    // Card 350 + 500 = 850. Cash declared 1200. Tips 850 + 1200 = 2050. Nothing paid: owed 850.
    const r = tipsByEmployee(
      day({
        captures: [
          { tipCents: 350, employeeId: ANA },
          { tipCents: 500, employeeId: ANA },
        ],
        declarations: [{ employeeId: ANA, amountCents: 1200 }],
        balances: [{ employeeId: ANA, earnedCents: 850, paidCents: 0 }],
        close: { tipCents: 850, cardTipsPaidCents: 0 },
        ledgerOwedCents: 850,
      }),
    );
    const ana = {
      employeeId: ANA,
      displayName: 'Ana',
      cashTipsDeclaredCents: 1200,
      cardTipsCents: 850,
      tipsCents: 2050,
      cardTipsPaidCents: 0,
      cardTipsOwedCents: 850,
    };
    expect(r).toEqual({
      employees: [ana],
      unassignedCardTipsCents: 0,
      totals: {
        cashTipsDeclaredCents: 1200,
        cardTipsCents: 850,
        tipsCents: 2050,
        cardTipsPaidCents: 0,
        cardTipsOwedCents: 850,
      },
    });
  });

  it('day 3, 2026-11-03: two drivers, sorted by name, one paid in full', () => {
    // Ana: card 400, owed 400. Ben: card 300 paid 300 (owed 0), cash 600, tips 900.
    // Totals: cash 600, card 700, tips 1300, paid 300, owed 400.
    const r = tipsByEmployee(
      day({
        captures: [
          { tipCents: 300, employeeId: BEN },
          { tipCents: 400, employeeId: ANA },
        ],
        declarations: [{ employeeId: BEN, amountCents: 600 }],
        payouts: [{ employeeId: BEN, amountCents: 300 }],
        balances: [
          { employeeId: BEN, earnedCents: 300, paidCents: 300 },
          { employeeId: ANA, earnedCents: 400, paidCents: 0 },
        ],
        close: { tipCents: 700, cardTipsPaidCents: 300 },
        ledgerOwedCents: 400,
      }),
    );
    expect(r.employees.map((e) => [e.displayName, e.tipsCents, e.cardTipsOwedCents])).toEqual([
      ['Ana', 400, 400],
      ['Ben', 900, 0],
    ]);
    expect(r.totals).toEqual({
      cashTipsDeclaredCents: 600,
      cardTipsCents: 700,
      tipsCents: 1300,
      cardTipsPaidCents: 300,
      cardTipsOwedCents: 400,
    });
  });

  it('day 4, 2026-11-04: a payout smaller than the tips leaves the rest owed', () => {
    // Card 1000, paid 400 the same day: owed 1000 - 400 = 600.
    const r = tipsByEmployee(
      day({
        captures: [{ tipCents: 1000, employeeId: ANA }],
        payouts: [{ employeeId: ANA, amountCents: 400 }],
        balances: [{ employeeId: ANA, earnedCents: 1000, paidCents: 400 }],
        close: { tipCents: 1000, cardTipsPaidCents: 400 },
        ledgerOwedCents: 600,
      }),
    );
    expect(r.employees[0]).toMatchObject({
      cardTipsCents: 1000,
      cardTipsPaidCents: 400,
      cardTipsOwedCents: 600,
    });
  });

  it('days 5 and 6, 2026-11-05/06: tips earned one day are paid out the next', () => {
    // Day 5: Ben card 500, owed 500. Day 6: no new tips, paid 500, owed 500 - 500 = 0.
    const five = tipsByEmployee(
      day({
        captures: [{ tipCents: 500, employeeId: BEN }],
        balances: [{ employeeId: BEN, earnedCents: 500, paidCents: 0 }],
        close: { tipCents: 500, cardTipsPaidCents: 0 },
        ledgerOwedCents: 500,
      }),
    );
    expect(five.employees[0]).toMatchObject({ cardTipsCents: 500, cardTipsOwedCents: 500 });
    const six = tipsByEmployee(
      day({
        payouts: [{ employeeId: BEN, amountCents: 500 }],
        balances: [{ employeeId: BEN, earnedCents: 500, paidCents: 500 }],
        close: { tipCents: 0, cardTipsPaidCents: 500 },
      }),
    );
    expect(six.employees).toEqual([
      { ...zero, employeeId: BEN, displayName: 'Ben', cardTipsPaidCents: 500 },
    ]);
    // Day 7 with nothing new: Ben's tips are all paid, so he is not listed.
    expect(
      tipsByEmployee(day({ balances: [{ employeeId: BEN, earnedCents: 500, paidCents: 500 }] }))
        .employees,
    ).toEqual([]);
  });

  it('day 7, 2026-11-07: a refund on a tipped order leaves the tip as recorded', () => {
    // The order's $20.00 was refunded; the POS refunds the order amount only, never the tip
    // (Q-10), so the daily close still shows the 700 tip and so does this report.
    const r = tipsByEmployee(
      day({
        captures: [{ tipCents: 700, employeeId: ANA }],
        balances: [{ employeeId: ANA, earnedCents: 700, paidCents: 0 }],
        close: { tipCents: 700, cardTipsPaidCents: 0 },
        ledgerOwedCents: 700,
      }),
    );
    expect(r.totals).toMatchObject({ cardTipsCents: 700, cardTipsOwedCents: 700 });
  });

  it('day 8, 2026-11-08: a day closed after midnight, with a tip not yet given to a driver', () => {
    // A delivery paid at 01:30 on Nov 9 belongs to Nov 8 (cutoff 04:00): the hub selected it.
    // Ana card 450 (delivered); 250 on an order still out: unassigned. 450 + 250 = 700.
    const r = tipsByEmployee(
      day({
        captures: [
          { tipCents: 450, employeeId: ANA },
          { tipCents: 250, employeeId: null },
        ],
        balances: [{ employeeId: ANA, earnedCents: 450, paidCents: 0 }],
        close: { tipCents: 700, cardTipsPaidCents: 0 },
        ledgerOwedCents: 450,
      }),
    );
    expect(r.unassignedCardTipsCents).toBe(250);
    expect(r.totals).toMatchObject({ cardTipsCents: 450, tipsCents: 450, cardTipsOwedCents: 450 });
  });

  it('day 9, 2026-11-09: tips still owed from earlier days show with nothing new today', () => {
    // Earned 850 over earlier days, 550 paid then: owed 850 - 550 = 300.
    const r = tipsByEmployee(
      day({
        balances: [{ employeeId: ANA, earnedCents: 850, paidCents: 550 }],
        ledgerOwedCents: 300,
      }),
    );
    expect(r.employees).toEqual([
      { ...zero, employeeId: ANA, displayName: 'Ana', cardTipsOwedCents: 300 },
    ]);
  });

  it('throws rather than give a second answer to the daily close or the ledger', () => {
    const base = {
      captures: [{ tipCents: 500, employeeId: ANA }],
      payouts: [{ employeeId: ANA, amountCents: 200 }],
      balances: [{ employeeId: ANA, earnedCents: 500, paidCents: 200 }],
      close: { tipCents: 500, cardTipsPaidCents: 200 },
      ledgerOwedCents: 300,
    };
    expect(tipsByEmployee(day(base)).totals.cardTipsOwedCents).toBe(300);
    const kind = (over: Partial<TipsDayInput>) => {
      try {
        tipsByEmployee(day({ ...base, ...over }));
      } catch (error) {
        return error instanceof TipsDisagreeError ? error.kind : 'OTHER';
      }
      return 'NONE';
    };
    expect(kind({ close: { tipCents: 499, cardTipsPaidCents: 200 } })).toBe('CARD_TIPS');
    expect(kind({ close: { tipCents: 500, cardTipsPaidCents: 201 } })).toBe('CARD_TIPS_PAID');
    expect(kind({ ledgerOwedCents: 301 })).toBe('CARD_TIPS_OWED');
    expect(kind({ balances: [{ employeeId: ANA, earnedCents: 500, paidCents: 501 }] })).toBe(
      'OVERPAID',
    );
    expect(kind({ captures: [{ tipCents: -1, employeeId: ANA }] })).toBe('NEGATIVE');
    expect(kind({ employees: [{ id: BEN, displayName: 'Ben' }] })).toBe('UNKNOWN_EMPLOYEE');
    expect(kind({ captures: [{ tipCents: 0.5, employeeId: ANA }] })).toBe('OTHER');
  });
});
