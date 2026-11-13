import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SummaryReportSchema, type SummaryReport } from '@cassidys/contracts';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { SalesReportStore } from '../src/reports/sales';
import { daypartIndex, daypartStarts, SummaryReportStore } from '../src/reports/summary';
import { ToppingTally } from '../src/reports/toppings';
import { ITEMS, SIZES, reportShop, writeOrder, type ReportShop } from './helpers/report-orders';

/**
 * Wave 16 (w53): dayparts and coupons on the business summary, and a CSV building only its
 * own part. Monday 2026-11-09 in Watsonville (PST, UTC−8), day from the 4 AM cutoff. Sent:
 *
 *  O1 10:30 AM  Bread Sticks 10.00                              → before lunch
 *  O2 11:00 AM  Combination 20.00, coupon PIZZA5 −5.00 = 15.00   → lunch (its first minute)
 *  O3  1:59 PM  Combination 30.00, PIZZA5 −5.00, manual −2.00 = 23.00 → lunch
 *  O4  5:30 PM  Combination 40.00                               → dinner
 *  O5 11:45 PM  Bread Sticks 12.00                              → late
 *  O6  1:15 AM Tuesday, still Monday's: Combination 9.00, PIZZA5 −1.00 = 8.00 → late
 *  a cancelled 3 PM order with PIZZA5 (never counted).
 * Net 10 + 15 + 23 + 40 + 12 + 8 = 108.00; gross 121.00; discounts 13.00.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('business summary: dayparts, coupons, one part at a time (w53)', () => {
  let db: Db, store: SummaryReportStore, shop: ReportShop, early: ReportShop;
  const monday = { from: '2026-11-09', to: '2026-11-09' };
  const at = new Date('2026-11-10T18:00:00Z');

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_summary_w53'),
    });
    await resetAndMigrate(db);
    store = new SummaryReportStore(db);
    shop = await reportShop(db);
    const coupon = (cents: number) => ({ kind: 'COUPON' as const, label: 'PIZZA5', cents });
    const order = (sentAt: string, item: { id: string; name: string }, cents: number, more = {}) =>
      writeOrder(db, shop, {
        date: '2026-11-09',
        sentAt,
        lines: [{ item, size: item === ITEMS.sticks ? SIZES.regular : SIZES.large, cents }],
        ...more,
      });
    await order('2026-11-09T18:30:00Z', ITEMS.sticks, 1000);
    await order('2026-11-09T19:00:00Z', ITEMS.combination, 2000, { discounts: [coupon(500)] });
    await order('2026-11-09T21:59:00Z', ITEMS.combination, 3000, {
      discounts: [coupon(500), { kind: 'MANUAL', label: 'Manual discount', cents: 200 }],
    });
    await order('2026-11-10T01:30:00Z', ITEMS.combination, 4000);
    await order('2026-11-10T07:45:00Z', ITEMS.sticks, 1200);
    await order('2026-11-10T09:15:00Z', ITEMS.combination, 900, { discounts: [coupon(100)] });
    await order('2026-11-09T23:00:00Z', ITEMS.combination, 2000, {
      status: 'CANCELLED',
      discounts: [coupon(500)],
    });
    // Saturday: one order, and it used the coupon.
    await writeOrder(db, shop, {
      date: '2026-11-07',
      sentAt: '2026-11-07T20:00:00Z',
      lines: [{ item: ITEMS.combination, cents: 2000 }],
      discounts: [coupon(500)],
    });

    // A shop whose lunch starts at 10: a 10:30 AM order is lunch there, and 1 PM afternoon.
    early = await reportShop(db, {
      reportDayparts: { lunch: '10:00', afternoon: '13:00', dinner: '16:00', late: '20:00' },
    });
    for (const [sentAt, cents] of [
      ['2026-11-09T18:30:00Z', 1000],
      ['2026-11-09T21:00:00Z', 2000],
    ] as const)
      await writeOrder(db, early, {
        date: '2026-11-09',
        sentAt,
        lines: [{ item: ITEMS.combination, cents }],
      });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await db.destroy();
  });

  const report = async (s = shop): Promise<SummaryReport> =>
    SummaryReportSchema.parse(await store.report(s.locationId, monday, at));

  it('splits the day into its parts by when each order was sent, with the default hours', async () => {
    const r = await report();
    expect(r.totals).toMatchObject({ orders: 6, grossCents: 12100, discountCents: 1300 });
    expect(r.totals.netCents).toBe(10800);
    expect(r.dayparts).toEqual([
      // 10.00 / 108.00 = 9.259% → 926.
      {
        daypart: 'EARLY',
        startsAt: '04:00',
        endsAt: '11:00',
        orders: 1,
        netCents: 1000,
        shareBps: 926,
        averageCents: 1000,
      },
      // 15 + 23 = 38.00 (35.185%), 19.00 each. 11:00 sharp is lunch; 1:59 PM still is.
      {
        daypart: 'LUNCH',
        startsAt: '11:00',
        endsAt: '14:00',
        orders: 2,
        netCents: 3800,
        shareBps: 3519,
        averageCents: 1900,
      },
      {
        daypart: 'AFTERNOON',
        startsAt: '14:00',
        endsAt: '17:00',
        orders: 0,
        netCents: 0,
        shareBps: 0,
        averageCents: 0,
      },
      {
        daypart: 'DINNER',
        startsAt: '17:00',
        endsAt: '21:00',
        orders: 1,
        netCents: 4000,
        shareBps: 3704,
        averageCents: 4000,
      },
      // 11:45 PM and 1:15 AM (the same business day): 12 + 8 = 20.00.
      {
        daypart: 'LATE',
        startsAt: '21:00',
        endsAt: '04:00',
        orders: 2,
        netCents: 2000,
        shareBps: 1852,
        averageCents: 1000,
      },
    ]);
    // The rounded shares add to 100.01%: why the screen says shares may not add to 100.
    expect(r.dayparts.reduce((s, d) => s + d.shareBps, 0)).toBe(10_001);
    // Reconciles with the sales report's hourly section, order for order, cent for cent.
    const sales = await new SalesReportStore(db).report(shop.locationId, monday, at);
    expect(r.dayparts.reduce((s, d) => s + d.orders, 0)).toBe(
      sales.hourly.reduce((s, h) => s + h.orders, 0),
    );
    expect(r.dayparts.reduce((s, d) => s + d.netCents, 0)).toBe(
      sales.hourly.reduce((s, h) => s + h.netCents, 0),
    );
  });

  it("uses the shop's own daypart hours from its settings", async () => {
    const r = await report(early);
    expect(r.dayparts.map((d) => [d.daypart, d.startsAt, d.endsAt, d.orders, d.netCents])).toEqual([
      ['EARLY', '04:00', '10:00', 0, 0],
      ['LUNCH', '10:00', '13:00', 1, 1000],
      ['AFTERNOON', '13:00', '16:00', 1, 2000],
      ['DINNER', '16:00', '20:00', 0, 0],
      ['LATE', '20:00', '04:00', 0, 0],
    ]);
  });

  it('lists each coupon and discount: used, given, the sales with it and the average without', async () => {
    const r = await report();
    expect(r.coupons).toEqual([
      // O2, O3, O6: 5 + 5 + 1 = 11.00 off; their net 15 + 23 + 8 = 46.00, 15.33 each; the
      // other three 62.00, 20.67 each.
      {
        kind: 'COUPON',
        label: 'PIZZA5',
        uses: 3,
        orders: 3,
        discountCents: 1100,
        netCents: 4600,
        averageCents: 1533,
        averageWithoutCents: 2067,
      },
      // O3 only: 23.00; the other five 85.00, 17.00 each.
      {
        kind: 'MANUAL',
        label: 'Manual discount',
        uses: 1,
        orders: 1,
        discountCents: 200,
        netCents: 2300,
        averageCents: 2300,
        averageWithoutCents: 1700,
      },
    ]);
    // The same discounts the sales report lists, to the cent.
    const sales = await new SalesReportStore(db).report(shop.locationId, monday, at);
    expect(r.coupons.map((c) => [c.kind, c.label, c.uses, c.orders, c.discountCents])).toEqual(
      sales.discounts.map((d) => [d.kind, d.label, d.uses, d.orders, d.cents]),
    );
    expect(r.coupons.reduce((s, c) => s + c.discountCents, 0)).toBe(r.totals.discountCents);
  });

  it('has no average without a discount when every order used it, and nothing on an empty day', async () => {
    const saturday = SummaryReportSchema.parse(
      await store.report(shop.locationId, { from: '2026-11-07', to: '2026-11-07' }, at),
    );
    expect(saturday.coupons).toEqual([
      {
        kind: 'COUPON',
        label: 'PIZZA5',
        uses: 1,
        orders: 1,
        discountCents: 500,
        netCents: 1500,
        averageCents: 1500,
        averageWithoutCents: null,
      },
    ]);
    const sunday = SummaryReportSchema.parse(
      await store.report(shop.locationId, { from: '2026-11-08', to: '2026-11-08' }, at),
    );
    expect(sunday.coupons).toEqual([]);
    expect(sunday.dayparts.every((d) => d.orders === 0 && d.shareBps === 0)).toBe(true);
  });

  it('builds only the part a CSV asks for', async () => {
    const full = await report();
    const sales = vi.spyOn(SalesReportStore.prototype, 'report');
    const tally = vi.spyOn(ToppingTally.prototype, 'addOrder');

    const toppings = await store.report(shop.locationId, monday, at, ['ingredients']);
    expect(toppings.ingredients).toEqual(full.ingredients);
    expect(sales).not.toHaveBeenCalled();
    expect(toppings.specialties).toEqual([]);
    expect(toppings.items).toEqual([]);

    const channels = await store.report(shop.locationId, monday, at, ['channels']);
    expect(channels.channels).toEqual(full.channels);
    expect(channels.orderTypes).toEqual(full.orderTypes);
    // Once: these dates only, never the period before; no order's cart is read.
    expect(sales).toHaveBeenCalledTimes(1);
    expect(tally).toHaveBeenCalledTimes(6);
    expect(channels.ingredients).toEqual([]);
    expect(channels.hadPreviousSales).toBe(false);
    expect(channels.figures.netCents).toEqual({ now: 0, before: 0, change: 0, changeBps: null });

    const coupons = await store.report(shop.locationId, monday, at, ['coupons']);
    expect(coupons.coupons).toEqual(full.coupons);
    const dayparts = await store.report(shop.locationId, monday, at, ['dayparts']);
    expect(dayparts.dayparts).toEqual(full.dayparts);
  });
});

describe('dayparts: where each part starts', () => {
  const cutoff = 4 * 60;
  it('takes the shop setting when its times come one after another from the cutoff', () => {
    expect(
      daypartStarts({ lunch: '10:30', afternoon: '13:00', dinner: '16:30', late: '22:00' }, cutoff),
    ).toEqual([
      { daypart: 'EARLY', start: 240 },
      { daypart: 'LUNCH', start: 630 },
      { daypart: 'AFTERNOON', start: 780 },
      { daypart: 'DINNER', start: 990 },
      { daypart: 'LATE', start: 1320 },
    ]);
    // Late may start after midnight, still before the 4 AM cutoff.
    expect(
      daypartStarts({ lunch: '11:00', afternoon: '14:00', dinner: '17:00', late: '00:30' }, cutoff)
        .map((p) => p.start)
        .at(-1),
    ).toBe(30);
  });

  it('falls back to 11, 2, 5 and 9 for a missing, unreadable or out-of-order setting', () => {
    const defaults = [240, 660, 840, 1020, 1260];
    for (const setting of [
      undefined,
      'lunch at noon',
      { lunch: '11:00', afternoon: '14:00', dinner: '17:00' },
      { lunch: '14:00', afternoon: '11:00', dinner: '17:00', late: '21:00' },
      { lunch: '11:00', afternoon: '14:00', dinner: '14:00', late: '21:00' },
      { lunch: '11:00', afternoon: '14:00', dinner: '17:00', late: '25:00' },
      // 5 AM late would come before lunch counted from the 4 AM cutoff.
      { lunch: '11:00', afternoon: '14:00', dinner: '17:00', late: '05:00' },
    ])
      expect(daypartStarts(setting, cutoff).map((p) => p.start)).toEqual(defaults);
  });

  it('puts a minute in the last part started by then, counting the day from the cutoff', () => {
    const parts = daypartStarts(undefined, cutoff);
    const at = (h: number, m = 0) => daypartIndex(h * 60 + m, parts, cutoff);
    expect([at(4), at(10, 59), at(11), at(13, 59), at(14), at(16, 59), at(17)]).toEqual([
      0, 0, 1, 1, 2, 2, 3,
    ]);
    expect([at(20, 59), at(21), at(23, 59), at(0), at(3, 59)]).toEqual([3, 4, 4, 4, 4]);
  });
});
