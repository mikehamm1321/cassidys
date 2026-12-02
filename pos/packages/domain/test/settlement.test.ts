import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { PosCredit, SettlementBatch } from '@cassidys/contracts';
import { reconcileSettlementDay } from '../src/reports/settlement';
import { businessDate } from '../src/time/business-date';

/**
 * M6-T13 hand-computed fixtures. Every number below was worked out on paper first; the
 * arithmetic is written next to each day so the lead can recompute it. Amounts are cents.
 */
const batch = (over: Partial<SettlementBatch> = {}): SettlementBatch => ({
  terminal: 'T1',
  batchRef: null,
  salesCount: 0,
  salesCents: 0,
  refundsCount: 0,
  refundsCents: 0,
  feesCents: null,
  deposit: null,
  ...over,
});
const pos = (over: Partial<PosCredit> = {}): PosCredit => ({
  salesCount: 0,
  salesCents: 0,
  refundsCount: 0,
  refundsCents: 0,
  ...over,
});

describe('settlement reconciliation fixtures (M6-T13)', () => {
  it('day 1, 2026-11-01: exact match, one terminal, no fees or deposit entered', () => {
    // POS 12 Credit sales $314.50; batch 12 sales $314.50. Net 31450 - 0 = 31450.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-01',
      pos: pos({ salesCount: 12, salesCents: 31_450 }),
      batches: [batch({ salesCount: 12, salesCents: 31_450 })],
    });
    expect(r).toEqual({
      status: 'MATCHED',
      batchTotals: {
        salesCount: 12,
        salesCents: 31_450,
        refundsCount: 0,
        refundsCents: 0,
        netCents: 31_450,
      },
      fees: { status: 'NOT_ENTERED', enteredCents: 0 },
      differences: [],
      deposits: [],
      batchesWithoutDeposit: 1,
    });
  });

  it('day 2, 2026-11-02: one card sale missing from the POS (pressed Cash for a $18.89 card)', () => {
    // POS 9 sales $228.75. Batch 10 sales $247.64. Count 10 - 9 = +1; cents 24764 - 22875 = +1889.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-02',
      pos: pos({ salesCount: 9, salesCents: 22_875 }),
      batches: [batch({ salesCount: 10, salesCents: 24_764 })],
    });
    expect(r.status).toBe('DIFFERENCES');
    expect(r.differences).toEqual([
      { kind: 'SALES_COUNT', pos: 9, batch: 10, difference: 1 },
      { kind: 'SALES_CENTS', pos: 22_875, batch: 24_764, difference: 1_889 },
    ]);
  });

  it('days 3 and 4: a refund keyed on a later day than its sale matches each day on its own', () => {
    // Day 3: 6 sales $152.30 both sides. Day 4: 4 sales $91.20 and 1 refund $24.50 (for a
    // day-3 sale) both sides; the POS records the refund on day 4, the terminal batches it on
    // day 4. Day-4 net 9120 - 2450 = 6670.
    const day3 = reconcileSettlementDay({
      businessDate: '2026-11-03',
      pos: pos({ salesCount: 6, salesCents: 15_230 }),
      batches: [batch({ salesCount: 6, salesCents: 15_230 })],
    });
    const day4 = reconcileSettlementDay({
      businessDate: '2026-11-04',
      pos: pos({ salesCount: 4, salesCents: 9_120, refundsCount: 1, refundsCents: 2_450 }),
      batches: [batch({ salesCount: 4, salesCents: 9_120, refundsCount: 1, refundsCents: 2_450 })],
    });
    expect(day3.status).toBe('MATCHED');
    expect(day4.status).toBe('MATCHED');
    expect(day4.batchTotals?.netCents).toBe(6_670);
  });

  it('day 5, 2026-11-05: two terminals add up to the POS day', () => {
    // T1 11 sales $269.12, 1 refund $8.99. T2 6 sales $144.25, 1 refund $6.99.
    // Sales 11 + 6 = 17, 26912 + 14425 = 41337. Refunds 1 + 1 = 2, 899 + 699 = 1598.
    // Net 41337 - 1598 = 39739. POS: 17 / 41337 / 2 / 1598.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-05',
      pos: pos({ salesCount: 17, salesCents: 41_337, refundsCount: 2, refundsCents: 1_598 }),
      batches: [
        batch({
          terminal: 'T1',
          batchRef: '0412',
          salesCount: 11,
          salesCents: 26_912,
          refundsCount: 1,
          refundsCents: 899,
        }),
        batch({
          terminal: 'T2',
          batchRef: '0388',
          salesCount: 6,
          salesCents: 14_425,
          refundsCount: 1,
          refundsCents: 699,
        }),
      ],
    });
    expect(r.status).toBe('MATCHED');
    expect(r.batchTotals).toEqual({
      salesCount: 17,
      salesCents: 41_337,
      refundsCount: 2,
      refundsCents: 1_598,
      netCents: 39_739,
    });
    expect(r.batchesWithoutDeposit).toBe(2);
  });

  it('day 6, 2026-11-06: closed after midnight, the 00:40 sale stays on the business day', () => {
    // The shop's day starts at 04:00 (America/Los_Angeles, PST = UTC-8 after Nov 1). A $23.45
    // sale at 00:40 on Nov 7 (08:40Z) belongs to business day Nov 6, by the existing
    // business-date rule. The terminal batch closed at 00:55 holds it too: 8 sales $198.90.
    expect(businessDate(new Date('2026-11-07T08:40:00Z'), 'America/Los_Angeles', '04:00')).toBe(
      '2026-11-06',
    );
    const late = pos({ salesCount: 8, salesCents: 19_890 });
    const r = reconcileSettlementDay({
      businessDate: '2026-11-06',
      pos: late,
      batches: [batch({ batchRef: '0413', salesCount: 8, salesCents: 19_890 })],
    });
    expect(r.status).toBe('MATCHED');
    // Entered under the calendar date instead: Nov 7 has a batch and no POS Credit, Nov 6 has
    // POS Credit and no batch. Both are listed, never silently moved.
    const wrongDay = reconcileSettlementDay({
      businessDate: '2026-11-07',
      pos: pos(),
      batches: [batch({ batchRef: '0413', salesCount: 8, salesCents: 19_890 })],
    });
    expect(wrongDay.status).toBe('DIFFERENCES');
    expect(wrongDay.differences).toEqual([{ kind: 'BATCH_WITHOUT_POS' }]);
    const missing = reconcileSettlementDay({
      businessDate: '2026-11-06',
      pos: late,
      batches: null,
    });
    expect(missing.status).toBe('NO_BATCH');
    expect(missing.differences).toEqual([{ kind: 'POS_WITHOUT_BATCH' }]);
  });

  it('day 7, 2026-11-07: fees entered and the deposit equals batch net of fees', () => {
    // 10 sales $250.00, 1 refund $10.00, fees $8.12. 25000 - 1000 - 812 = 23188 = deposit $231.88.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-07',
      pos: pos({ salesCount: 10, salesCents: 25_000, refundsCount: 1, refundsCents: 1_000 }),
      batches: [
        batch({
          salesCount: 10,
          salesCents: 25_000,
          refundsCount: 1,
          refundsCents: 1_000,
          feesCents: 812,
          deposit: { date: '2026-11-09', amountCents: 23_188, reference: 'DEP-1109' },
        }),
      ],
    });
    expect(r.status).toBe('MATCHED');
    expect(r.fees).toEqual({ status: 'ENTERED', enteredCents: 812 });
    expect(r.deposits).toEqual([
      {
        reference: 'DEP-1109',
        date: '2026-11-09',
        amountCents: 23_188,
        businessDates: ['2026-11-07'],
        status: 'MATCHED',
        expectedCents: 23_188,
        differenceCents: 0,
      },
    ]);
    expect(r.batchesWithoutDeposit).toBe(0);
  });

  it('day 8, 2026-11-08: fees not entered, so the deposit is shown but not checked', () => {
    // 7 sales $164.50 both sides. Deposit $160.00 entered, fees blank: no rate is assumed,
    // the $4.50 gap is not called a fee and not called a difference.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-08',
      pos: pos({ salesCount: 7, salesCents: 16_450 }),
      batches: [
        batch({
          salesCount: 7,
          salesCents: 16_450,
          deposit: { date: '2026-11-10', amountCents: 16_000, reference: 'DEP-1110' },
        }),
      ],
    });
    expect(r.status).toBe('MATCHED');
    expect(r.fees).toEqual({ status: 'NOT_ENTERED', enteredCents: 0 });
    expect(r.deposits[0]).toMatchObject({
      status: 'FEES_NOT_ENTERED',
      amountCents: 16_000,
      expectedCents: null,
      differenceCents: null,
    });
  });

  describe('days 9 and 10: one deposit covering two days', () => {
    // Day 9: 9 sales $213.00, fees $6.90: 21300 - 0 - 690 = 20610.
    // Day 10: 8 sales $196.00, 1 refund $3.00, fees $3.95: 19600 - 300 - 395 = 18905.
    // Deposit DEP-1112 on 2026-11-12: 20610 + 18905 = 39515 = $395.15.
    const deposit = { date: '2026-11-12', amountCents: 39_515, reference: 'DEP-1112' };
    const day9 = batch({ salesCount: 9, salesCents: 21_300, feesCents: 690, deposit });
    const day10 = batch({
      salesCount: 8,
      salesCents: 19_600,
      refundsCount: 1,
      refundsCents: 300,
      feesCents: 395,
      deposit,
    });
    const pos9 = pos({ salesCount: 9, salesCents: 21_300 });
    const pos10 = pos({ salesCount: 8, salesCents: 19_600, refundsCount: 1, refundsCents: 300 });

    it('checks the deposit against both days from either day', () => {
      const a = reconcileSettlementDay({
        businessDate: '2026-11-09',
        pos: pos9,
        batches: [day9],
        otherDayBatches: [{ businessDate: '2026-11-10', batch: day10 }],
      });
      const b = reconcileSettlementDay({
        businessDate: '2026-11-10',
        pos: pos10,
        batches: [day10],
        // Same-day rows passed again are ignored, never counted twice.
        otherDayBatches: [
          { businessDate: '2026-11-09', batch: day9 },
          { businessDate: '2026-11-10', batch: day10 },
        ],
      });
      for (const r of [a, b]) {
        expect(r.status).toBe('MATCHED');
        expect(r.deposits).toEqual([
          {
            reference: 'DEP-1112',
            date: '2026-11-12',
            amountCents: 39_515,
            businessDates: ['2026-11-09', '2026-11-10'],
            status: 'MATCHED',
            expectedCents: 39_515,
            differenceCents: 0,
          },
        ]);
      }
    });

    it('without the other day the same deposit is $189.05 over (it pays day 10 too)', () => {
      // 39515 - 20610 = 18905.
      const r = reconcileSettlementDay({ businessDate: '2026-11-09', pos: pos9, batches: [day9] });
      expect(r.status).toBe('DIFFERENCES');
      expect(r.differences).toEqual([
        {
          kind: 'DEPOSIT_DIFFERS',
          reference: 'DEP-1112',
          expectedCents: 20_610,
          depositCents: 39_515,
          difference: 18_905,
        },
      ]);
    });

    it('a reference entered with two different amounts is a conflict, not a guess', () => {
      const other = batch({ ...day10, deposit: { ...deposit, amountCents: 39_500 } });
      const r = reconcileSettlementDay({
        businessDate: '2026-11-09',
        pos: pos9,
        batches: [day9],
        otherDayBatches: [{ businessDate: '2026-11-10', batch: other }],
      });
      expect(r.differences).toEqual([{ kind: 'DEPOSIT_CONFLICT', reference: 'DEP-1112' }]);
      expect(r.deposits[0]).toMatchObject({ status: 'CONFLICT', date: null, amountCents: null });
    });

    it('one day without fees stops the two-day check', () => {
      const r = reconcileSettlementDay({
        businessDate: '2026-11-09',
        pos: pos9,
        batches: [day9],
        otherDayBatches: [{ businessDate: '2026-11-10', batch: { ...day10, feesCents: null } }],
      });
      expect(r.status).toBe('MATCHED');
      expect(r.deposits[0]?.status).toBe('FEES_NOT_ENTERED');
    });
  });

  it('day 11, 2026-11-11: the deposit is $1.00 short of batch net of fees', () => {
    // 5 sales $120.00, fees $4.00: 12000 - 400 = 11600. Deposit $115.00: 11500 - 11600 = -100.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-11',
      pos: pos({ salesCount: 5, salesCents: 12_000 }),
      batches: [
        batch({
          salesCount: 5,
          salesCents: 12_000,
          feesCents: 400,
          deposit: { date: '2026-11-13', amountCents: 11_500, reference: 'DEP-1113' },
        }),
      ],
    });
    expect(r.status).toBe('DIFFERENCES');
    expect(r.differences).toEqual([
      {
        kind: 'DEPOSIT_DIFFERS',
        reference: 'DEP-1113',
        expectedCents: 11_600,
        depositCents: 11_500,
        difference: -100,
      },
    ]);
  });

  it('day 12, 2026-11-12: POS Credit and no batch entered', () => {
    const r = reconcileSettlementDay({
      businessDate: '2026-11-12',
      pos: pos({ salesCount: 3, salesCents: 5_670 }),
      batches: null,
    });
    expect(r).toEqual({
      status: 'NO_BATCH',
      batchTotals: null,
      fees: null,
      differences: [{ kind: 'POS_WITHOUT_BATCH' }],
      deposits: [],
      batchesWithoutDeposit: 0,
    });
  });

  it('day 13, 2026-11-13: nothing recorded and nothing entered', () => {
    const r = reconcileSettlementDay({ businessDate: '2026-11-13', pos: pos(), batches: null });
    expect(r.status).toBe('NO_ACTIVITY');
    expect(r.differences).toEqual([]);
    // A zero batch on a quiet day agrees with a quiet POS.
    expect(
      reconcileSettlementDay({ businessDate: '2026-11-13', pos: pos(), batches: [batch()] }).status,
    ).toBe('MATCHED');
  });

  it('day 14, 2026-11-14: refund count differs while the refund cents agree', () => {
    // POS recorded 2 refunds totalling $10.00 (two $5.00 refunds); the batch shows one $10.00.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-14',
      pos: pos({ salesCount: 5, salesCents: 10_000, refundsCount: 2, refundsCents: 1_000 }),
      batches: [batch({ salesCount: 5, salesCents: 10_000, refundsCount: 1, refundsCents: 1_000 })],
    });
    expect(r.differences).toEqual([{ kind: 'REFUNDS_COUNT', pos: 2, batch: 1, difference: -1 }]);
  });

  it('day 15, 2026-11-15: fees entered for one terminal of two', () => {
    // T1 fees $3.10, T2 blank: PARTLY_ENTERED, entered 310.
    const r = reconcileSettlementDay({
      businessDate: '2026-11-15',
      pos: pos({ salesCount: 3, salesCents: 6_000 }),
      batches: [
        batch({ terminal: 'T1', salesCount: 2, salesCents: 4_000, feesCents: 310 }),
        batch({ terminal: 'T2', salesCount: 1, salesCents: 2_000 }),
      ],
    });
    expect(r.status).toBe('MATCHED');
    expect(r.fees).toEqual({ status: 'PARTLY_ENTERED', enteredCents: 310 });
  });
});

describe('settlement reconciliation properties', () => {
  const money = fc.integer({ min: 0, max: 5_000_000 });
  const n = fc.integer({ min: 0, max: 500 });
  const arbBatch = fc.record({
    salesCount: n,
    salesCents: money,
    refundsCount: n,
    refundsCents: money,
  });
  it('never reports MATCHED when a count or a total differs', () => {
    fc.assert(
      fc.property(
        fc.array(arbBatch, { minLength: 1, maxLength: 4 }),
        fc.record({
          salesCount: fc.integer({ min: -20, max: 2_000 }),
          salesCents: fc.integer({ min: -100_000, max: 20_000_000 }),
          refundsCount: fc.integer({ min: -20, max: 2_000 }),
          refundsCents: fc.integer({ min: -100_000, max: 20_000_000 }),
        }),
        fc.boolean(),
        (raw, posRaw, copy) => {
          const batches = raw.map((b) =>
            batch({
              ...b,
              // Keep the contract rule: a total needs a count.
              salesCount: b.salesCents > 0 && b.salesCount === 0 ? 1 : b.salesCount,
              refundsCount: b.refundsCents > 0 && b.refundsCount === 0 ? 1 : b.refundsCount,
            }),
          );
          const sum = (k: keyof PosCredit) => batches.reduce((s, b) => s + b[k], 0);
          const side: PosCredit = copy
            ? {
                salesCount: sum('salesCount'),
                salesCents: sum('salesCents'),
                refundsCount: sum('refundsCount'),
                refundsCents: sum('refundsCents'),
              }
            : posRaw;
          const r = reconcileSettlementDay({ businessDate: '2026-11-20', pos: side, batches });
          const equal =
            side.salesCount === sum('salesCount') &&
            side.salesCents === sum('salesCents') &&
            side.refundsCount === sum('refundsCount') &&
            side.refundsCents === sum('refundsCents');
          if (!equal) expect(r.status).not.toBe('MATCHED');
          else expect(r.status).toBe('MATCHED');
          if (r.status === 'MATCHED') expect(r.differences).toEqual([]);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('a deposit is MATCHED only when it equals batches net of every entered fee', () => {
    fc.assert(
      fc.property(money, money, fc.integer({ min: 0, max: 100_000 }), money, (s, r, f, d) => {
        const refunds = Math.min(r, s);
        const out = reconcileSettlementDay({
          businessDate: '2026-11-20',
          pos: pos({ salesCount: 1, salesCents: s, refundsCount: 1, refundsCents: refunds }),
          batches: [
            batch({
              salesCount: 1,
              salesCents: s,
              refundsCount: 1,
              refundsCents: refunds,
              feesCents: f,
              deposit: { date: '2026-11-21', amountCents: d, reference: 'P' },
            }),
          ],
        });
        expect(out.deposits[0]?.status === 'MATCHED').toBe(d === s - refunds - f);
        expect(out.status === 'MATCHED').toBe(d === s - refunds - f);
      }),
    );
  });
});

describe('no floats in settlement money code', () => {
  // A grep as a test: money here is parsed from text and added as integers or BigInt.
  const root = new URL('../../../', import.meta.url);
  const files = [
    'packages/domain/src/reports/settlement.ts',
    'packages/domain/src/reports/settlement-source.ts',
    'packages/contracts/src/settlement.ts',
    'packages/database/src/reports/settlements.ts',
    'apps/api/src/routes/settlements.ts',
    'apps/admin/src/api/settlements.ts',
    'apps/admin/src/components/SettlementTab.tsx',
  ];
  it.each(files)('%s has no float money operations', (file) => {
    const text = readFileSync(new URL(file, root), 'utf8');
    expect(text).not.toMatch(
      /parseFloat|toFixed|Math\.round|\*[ \t]*100\b|\/[ \t]*100\b|\.\d+[ \t]*\*/,
    );
  });
});
