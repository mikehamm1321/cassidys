import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  averageHalfUp,
  averageTenths,
  compareCountTenths,
  compareRangesOf,
} from '../src/reports/compare';
import { SummaryReportStore } from '../src/reports/summary';
import { TrendReportStore } from '../src/reports/trend';
import { ITEMS, reportShop, writeOrder, type ReportShop } from './helpers/report-orders';

/**
 * RPT-R56 (audit G8): the summary and the trend against another comparison. Every expected
 * number is worked out by hand from the orders below; the shop is in Los Angeles with the 4 AM
 * cutoff (2026-11-29 is a Sunday, so 2026-11-27 is a Friday).
 */
describe('comparison ranges (RPT-R56)', () => {
  it('previous: the same number of days just before', () => {
    expect(compareRangesOf({ from: '2026-11-21', to: '2026-11-27' }, 'previous')).toEqual([
      { from: '2026-11-14', to: '2026-11-20' },
    ]);
  });

  it('lastYear: 52 weeks back, so a Friday meets a Friday (not the same date)', () => {
    // 2026-11-27 is a Friday; 364 days before is Friday 2025-11-28 (365 would be Thursday).
    expect(compareRangesOf({ from: '2026-11-27', to: '2026-11-27' }, 'lastYear')).toEqual([
      { from: '2025-11-28', to: '2025-11-28' },
    ]);
    // Across a leap day: Saturday 2025-03-01 against Saturday 2024-03-02.
    expect(compareRangesOf({ from: '2025-03-01', to: '2025-03-01' }, 'lastYear')).toEqual([
      { from: '2024-03-02', to: '2024-03-02' },
    ]);
  });

  it('weekday4: four weeks back for up to a week, whole weeks past a longer range', () => {
    expect(compareRangesOf({ from: '2026-11-27', to: '2026-11-27' }, 'weekday4')).toEqual([
      { from: '2026-11-20', to: '2026-11-20' },
      { from: '2026-11-13', to: '2026-11-13' },
      { from: '2026-11-06', to: '2026-11-06' },
      { from: '2026-10-30', to: '2026-10-30' },
    ]);
    expect(compareRangesOf({ from: '2026-11-21', to: '2026-11-27' }, 'weekday4')).toEqual([
      { from: '2026-11-14', to: '2026-11-20' },
      { from: '2026-11-07', to: '2026-11-13' },
      { from: '2026-10-31', to: '2026-11-06' },
      { from: '2026-10-24', to: '2026-10-30' },
    ]);
    // Ten days: moved by 14, 28, 42 and 56 days, never overlapping the chosen dates.
    expect(compareRangesOf({ from: '2026-11-18', to: '2026-11-27' }, 'weekday4')).toEqual([
      { from: '2026-11-04', to: '2026-11-13' },
      { from: '2026-10-21', to: '2026-10-30' },
      { from: '2026-10-07', to: '2026-10-16' },
      { from: '2026-09-23', to: '2026-10-02' },
    ]);
  });

  it('averages round half up: money to the cent, counts to tenths', () => {
    expect(averageHalfUp([5000, 4501, 4001])).toBe(4501); // 4500.67
    expect(averageHalfUp([5000, 4501, 4000])).toBe(4500); // 4500.33
    expect(averageHalfUp([1, 2])).toBe(2); // 1.5 rounds up
    expect(averageHalfUp([])).toBe(0);
    expect(averageTenths([3, 2, 2])).toBe(23); // 2.33 orders
    expect(averageTenths([10, 11, 10, 10])).toBe(103); // 10.25 → 10.3
    expect(averageTenths([])).toBe(0);
    // 2 orders against 2.3: whole numbers 2 and 2, change −0.3, −13.04% (−1304 bps).
    expect(compareCountTenths(2, 23)).toEqual({
      now: 2,
      before: 2,
      change: 0,
      changeBps: -1304,
      beforeTenths: 23,
      changeTenths: -3,
    });
    expect(compareCountTenths(0, 0)).toEqual({
      now: 0,
      before: 0,
      change: 0,
      changeBps: null,
      beforeTenths: 0,
      changeTenths: 0,
    });
  });
});

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('summary and trend comparisons (RPT-R56)', () => {
  let db: Db, summary: SummaryReportStore, trend: TrendReportStore;
  let lastYearShop: ReportShop, weekShop: ReportShop, emptyShop: ReportShop, rollShop: ReportShop;
  const at = new Date('2026-11-29T20:00:00Z');
  const friday = { from: '2026-11-27', to: '2026-11-27' };

  /** One counted order of one line on `date`, sent at 6 PM (02:00Z the next day). */
  const order = (
    shop: ReportShop,
    date: string,
    cents: number,
    more: Partial<Parameters<typeof writeOrder>[2]> = {},
  ) => {
    const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return writeOrder(db, shop, {
      date,
      sentAt: `${next}T02:00:00Z`,
      lines: [{ item: ITEMS.combination, cents }],
      ...more,
    });
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_compare'),
    });
    await resetAndMigrate(db);
    summary = new SummaryReportStore(db);
    trend = new TrendReportStore(db);

    /*
     * Last year's Friday. Friday 2026-11-27: N1 counter 30.00; N2 phone delivery 25.00 with a
     * 3.00 delivery fee; N3 counter 18.50 with a 1.50 coupon. Gross 73.50, discounts 1.50, net
     * 72.00, 3 orders, average 24.00, 3 items (1.00 an order), delivery fees 3.00.
     * Friday 2025-11-28 (364 days back): 40.00 and 20.00: net 60.00, 2 orders, average 30.00.
     * Decoys: Thursday 2026-11-26 (the day before) 10.00; Thursday 2025-11-27 (the same date a
     * year back) 99.00. Neither is last year's Friday.
     */
    lastYearShop = await reportShop(db);
    await order(lastYearShop, '2026-11-27', 3000);
    await order(lastYearShop, '2026-11-27', 2500, {
      channel: 'PHONE',
      type: 'DELIVERY',
      fees: [{ kind: 'DELIVERY', label: 'Delivery fee', cents: 300, taxable: false }],
    });
    await order(lastYearShop, '2026-11-27', 1850, {
      discounts: [{ kind: 'COUPON', label: 'SAVE', cents: 150 }],
    });
    await order(lastYearShop, '2025-11-28', 4000);
    await order(lastYearShop, '2025-11-28', 2000);
    await order(lastYearShop, '2026-11-26', 1000);
    await order(lastYearShop, '2025-11-27', 9900);

    /*
     * The same Friday against the 4 Fridays before, one shut. Friday 2026-11-27: 30.00 and
     * 25.00, net 55.00, 2 orders.
     *  W1 2026-11-20: 20.00, 20.00, 10.00: net 50.00, 3 orders.
     *  W2 2026-11-13: only a cancelled 50.00 order: no counted orders, left out.
     *  W3 2026-11-06: 35.00 and 10.01: net 45.01, 2 orders.
     *  W4 2026-10-30: 30.00 and 10.01: net 40.01, 2 orders.
     * Weeks used 3. Net 135.02 / 3 = 45.0067, 45.01 (rounded half up; a floor gives 45.00).
     * Orders 7 / 3 = 2.33, 2.3 (23 tenths; whole number 2). Average ticket of those weeks
     * 135.02 / 7 = 19.289, 19.29. Items per order 7 / 7 = 1.00.
     * Against them: net +9.99 (999 × 10000 / 4501 = 2219.5, +22.20%); orders 2 against 2.3,
     * −0.3 (−3 × 10000 / 23 = −1304.3, −13.04%); average 27.50 against 19.29, +8.21
     * (821 × 10000 / 1929 = 4256.1, +42.56%). A Thursday decoy (2026-11-26, 99.00) is not used.
     */
    weekShop = await reportShop(db);
    await order(weekShop, '2026-11-27', 3000);
    await order(weekShop, '2026-11-27', 2500);
    await order(weekShop, '2026-11-20', 2000);
    await order(weekShop, '2026-11-20', 2000);
    await order(weekShop, '2026-11-20', 1000);
    await order(weekShop, '2026-11-13', 5000, { status: 'CANCELLED' });
    await order(weekShop, '2026-11-06', 3500);
    await order(weekShop, '2026-11-06', 1001);
    await order(weekShop, '2026-10-30', 3000);
    await order(weekShop, '2026-10-30', 1001);
    await order(weekShop, '2026-11-26', 9900);

    // A shop with this Friday's sales and none on any Friday before.
    emptyShop = await reportShop(db);
    await order(emptyShop, '2026-11-27', 3000);
    await order(emptyShop, '2026-11-26', 3000);

    /*
     * The rolling 7-day average over 14 days, 2026-11-14 to 2026-11-27. Orders: 70.00 on
     * 11-08 (before the range, inside the first day's 7), 7.00 on 11-14, 14.00 on 11-20, 0.04 on
     * 11-27. Each day: the day and the 6 before, over 7, half up:
     *  11-14: 7000 + 700 = 7700 / 7 = 1100.  11-15 to 11-19: 700 / 7 = 100 (11-15's window
     *  11-09 to 11-15 no longer holds 11-08).  11-20: 700 + 1400 = 2100 / 7 = 300.
     *  11-21 to 11-26: 1400 / 7 = 200.  11-27: 4 / 7 = 0.57, 1 (a floor gives 0).
     */
    rollShop = await reportShop(db);
    await order(rollShop, '2026-11-08', 7000);
    await order(rollShop, '2026-11-14', 700);
    await order(rollShop, '2026-11-20', 1400);
    await order(rollShop, '2026-11-27', 4);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('compares a Friday with last year’s Friday, not the same date or the day before', async () => {
    const r = await summary.report(lastYearShop.locationId, friday, at, undefined, 'lastYear');
    expect(r.previous).toEqual({ from: '2025-11-28', to: '2025-11-28' });
    expect(r.compare).toEqual({
      mode: 'lastYear',
      ranges: [{ from: '2025-11-28', to: '2025-11-28', hadSales: true }],
      used: 1,
    });
    expect(r.hadPreviousSales).toBe(true);
    expect(r.figures.netCents).toEqual({ now: 7200, before: 6000, change: 1200, changeBps: 2000 });
    expect(r.figures.grossCents).toEqual({
      now: 7350,
      before: 6000,
      change: 1350,
      changeBps: 2250,
    });
    expect(r.figures.orders).toEqual({ now: 3, before: 2, change: 1, changeBps: 5000 });
    expect(r.figures.averageTicketCents).toEqual({
      now: 2400,
      before: 3000,
      change: -600,
      changeBps: -2000,
    });
    expect(r.figures.discountCents).toEqual({
      now: 150,
      before: 0,
      change: 150,
      changeBps: null,
    });
    expect(r.figures.deliveryFeeCents).toEqual({
      now: 300,
      before: 0,
      change: 300,
      changeBps: null,
    });
    expect(r.figures.itemsPerOrderHundredths).toEqual({
      now: 100,
      before: 100,
      change: 0,
      changeBps: 0,
    });

    const t = await trend.report(lastYearShop.locationId, friday, at, 'lastYear');
    expect(t.compare?.mode).toBe('lastYear');
    expect(t.previous.from).toBe('2025-11-28');
    expect(t.previous.totals).toMatchObject({ orders: 2, netCents: 6000 });
    expect(t.previous.days).toEqual([
      {
        date: '2025-11-28',
        orders: 2,
        netCents: 6000,
        refundCount: 0,
        refundCents: 0,
        netAfterRefundsCents: 6000,
      },
    ]);

    // The default is still the day before (Thursday's 10.00).
    const plain = await summary.report(lastYearShop.locationId, friday, at);
    expect(plain.previous).toEqual({ from: '2026-11-26', to: '2026-11-26' });
    expect(plain.figures.netCents.before).toBe(1000);
    expect(plain.compare).toEqual({
      mode: 'previous',
      ranges: [{ from: '2026-11-26', to: '2026-11-26', hadSales: true }],
      used: 1,
    });
  });

  it('averages the same weekday over the 4 weeks before, leaving out a week with no sales', async () => {
    const r = await summary.report(weekShop.locationId, friday, at, undefined, 'weekday4');
    expect(r.compare).toEqual({
      mode: 'weekday4',
      ranges: [
        { from: '2026-11-20', to: '2026-11-20', hadSales: true },
        { from: '2026-11-13', to: '2026-11-13', hadSales: false },
        { from: '2026-11-06', to: '2026-11-06', hadSales: true },
        { from: '2026-10-30', to: '2026-10-30', hadSales: true },
      ],
      used: 3,
    });
    expect(r.previous).toEqual({ from: '2026-11-20', to: '2026-11-20' });
    expect(r.hadPreviousSales).toBe(true);
    expect(r.figures.netCents).toEqual({ now: 5500, before: 4501, change: 999, changeBps: 2220 });
    expect(r.figures.grossCents).toEqual({
      now: 5500,
      before: 4501,
      change: 999,
      changeBps: 2220,
    });
    expect(r.figures.netAfterRefundsCents).toEqual({
      now: 5500,
      before: 4501,
      change: 999,
      changeBps: 2220,
    });
    expect(r.figures.orders).toEqual({
      now: 2,
      before: 2,
      change: 0,
      changeBps: -1304,
      beforeTenths: 23,
      changeTenths: -3,
    });
    expect(r.figures.averageTicketCents).toEqual({
      now: 2750,
      before: 1929,
      change: 821,
      changeBps: 4256,
    });
    expect(r.figures.itemsPerOrderHundredths).toEqual({
      now: 100,
      before: 100,
      change: 0,
      changeBps: 0,
    });
    expect(r.figures.refundCount).toEqual({
      now: 0,
      before: 0,
      change: 0,
      changeBps: null,
      beforeTenths: 0,
      changeTenths: 0,
    });
    // The chosen day's own figures do not move.
    expect(r.totals).toMatchObject({ orders: 2, netCents: 5500 });

    const t = await trend.report(weekShop.locationId, friday, at, 'weekday4');
    expect(t.compare).toEqual(r.compare);
    expect(t.previous).toEqual({
      from: '2026-11-20',
      to: '2026-11-20',
      totals: {
        orders: 2,
        ordersTenths: 23,
        grossCents: 4501,
        discountCents: 0,
        netCents: 4501,
        refundCount: 0,
        refundCountTenths: 0,
        refundCents: 0,
        netAfterRefundsCents: 4501,
      },
      days: [
        {
          date: '2026-11-20',
          orders: 2,
          ordersTenths: 23,
          netCents: 4501,
          refundCount: 0,
          refundCountTenths: 0,
          refundCents: 0,
          netAfterRefundsCents: 4501,
        },
      ],
    });
  });

  it('says there is nothing to compare when no earlier week had sales', async () => {
    const r = await summary.report(emptyShop.locationId, friday, at, undefined, 'weekday4');
    expect(r.hadPreviousSales).toBe(false);
    expect(r.compare?.used).toBe(0);
    expect(r.figures.netCents).toEqual({ now: 3000, before: 0, change: 3000, changeBps: null });
    expect(r.figures.orders).toMatchObject({ now: 1, before: 0, changeBps: null, beforeTenths: 0 });
    const year = await summary.report(emptyShop.locationId, friday, at, undefined, 'lastYear');
    expect(year.hadPreviousSales).toBe(false);
    expect(year.figures.netCents.changeBps).toBeNull();
    // The day before had sales, so the default comparison still has something.
    expect((await summary.report(emptyShop.locationId, friday, at)).hadPreviousSales).toBe(true);
  });

  it('carries a rolling 7-day average of net sales on a range of 14 days or more', async () => {
    const t = await trend.report(rollShop.locationId, { from: '2026-11-14', to: '2026-11-27' }, at);
    expect(t.days.map((d) => d.rolling7NetCents)).toEqual([
      1100, 100, 100, 100, 100, 100, 300, 200, 200, 200, 200, 200, 200, 1,
    ]);
    // A shorter range has none (too few days to draw a line).
    const short = await trend.report(
      rollShop.locationId,
      { from: '2026-11-15', to: '2026-11-27' },
      at,
    );
    expect(short.days.every((d) => d.rolling7NetCents === undefined)).toBe(true);
  });
});
