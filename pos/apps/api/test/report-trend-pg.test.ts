import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TrendReportSchema, type OrderSnapshot, type TrendReport } from '@cassidys/contracts';
import {
  createDb,
  MenuStore,
  resetAndMigrate,
  SalesReportStore,
  TrendReportStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  CASSIDYS_ADD_ON,
  CASSIDYS_CHEESE,
  CASSIDYS_SPECIALTY,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Wave 10: the trend report. Real orders through the API on Cassidy's menu (as the sales
 * and ProfitPlus tests make them), every figure worked out by hand from the price list:
 *  - Sun 2026-11-08 6:30 PM: a Large Pan Cheese with pepperoni (the day before);
 *  - Mon 2026-11-09 6:30 PM: two Large Combinations ($3 off), a ½ Combination / ½ Hawaiian
 *    with bacon swapped for the ham, a draft and a cancelled order (never counted);
 *  - Tue 3:30 AM: bread sticks, still Monday's business date (cutoff 4 AM), sent on Tuesday;
 *  - Tue 4:05 AM: a 2 liter Coke, Tuesday's business date;
 *  - another shop: a Combination on Monday, never in this shop's report.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('trend report (wave 10)', () => {
  let db: Db, app: FastifyInstance, other: FastifyInstance;
  let staff: StaffFixture, otherStaff: StaffFixture;
  const clock = fakeClock('2026-11-09T02:30:00Z');
  const location = systemIdGen.next();
  const otherLocation = systemIdGen.next();
  let n = 0;
  const post = (on: FastifyInstance, who: StaffFixture, url: string, payload: object) =>
    on.inject({
      method: 'POST',
      url,
      headers: { ...who.manager.headers, 'idempotency-key': `trend-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function order(
    lines: object[],
    opts: { submit?: boolean; discountCents?: number; at?: 'other' } = {},
  ): Promise<OrderSnapshot> {
    const on = opts.at === 'other' ? other : app;
    const who = opts.at === 'other' ? otherStaff : staff;
    const res = await post(on, who, '/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, opts.at === 'other' ? otherLocation : location, who),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode, res.body).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (opts.discountCents !== undefined) {
      const d = await post(on, who, `/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'AMOUNT', cents: opts.discountCents, reason: 'regular' },
            },
          },
        ],
      });
      expect(d.statusCode).toBe(200);
      o = d.json<OrderSnapshot>();
    }
    if (opts.submit === false) return o;
    const s = await post(on, who, `/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode, s.body).toBe(200);
    return s.json<OrderSnapshot>();
  }
  const at = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
    otherStaff = await refreshLogins(other, otherStaff);
  };

  const combos = { itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] };
  const split = {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
    sections: {
      style: 'HALVES',
      parts: [
        { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
        {
          portion: 'RIGHT',
          itemId: 'pizza_hawaiian',
          modifiers: [{ modifierId: 'bacon', action: 'SUBSTITUTE', replacesModifierId: 'ham' }],
        },
      ],
    },
  };
  const panPepperoni = {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [{ modifierId: 'crust_pan' }, { modifierId: 'pepperoni' }],
  };
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };
  const coke = {
    itemId: 'soda_2l',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'coke' }],
  };

  async function addLocation(id: string, slug: string): Promise<FastifyInstance> {
    await db
      .insertInto('locations')
      .values({
        id,
        slug,
        name: slug,
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(id, cassidysMenuInput(id), { updatedBy: null });
    await menus.publish(id);
    const built = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: slug }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await built.ready();
    return built;
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_trend'),
    });
    await resetAndMigrate(db);
    app = await addLocation(location, 'trend_api');
    other = await addLocation(otherLocation, 'trend_other');
    staff = await seedStaff(db, app, location, clock.now());
    otherStaff = await seedStaff(db, other, otherLocation, clock.now());

    await order([panPepperoni]);

    await at('2026-11-10T02:30:00Z'); // Monday 6:30 PM
    await order([combos], { discountCents: 300 });
    await order([split]);
    await order([combos], { submit: false });
    const cancelled = await order([split]);
    const c = await post(app, staff, `/v1/orders/${cancelled.id}/cancel`, {
      expectedRevision: cancelled.revision,
      reason: 'customer left',
    });
    expect(c.statusCode).toBe(200);
    await order([{ ...combos, quantity: 1 }], { at: 'other' });

    await at('2026-11-10T11:30:00Z'); // Tuesday 3:30 AM: still Monday's business day
    await order([sticks]);
    await at('2026-11-10T12:05:00Z'); // Tuesday 4:05 AM: Tuesday's
    await order([coke]);
    await at('2026-11-13T02:30:00Z'); // Thursday 6:30 PM
    await order([
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        modifiers: [{ modifierId: 'pesto_sauce' }, { modifierId: 'pepperoni' }],
      },
    ]);
  });
  afterAll(async () => {
    await app.close();
    await other.close();
    await db.destroy();
  });

  const report = async (from: string, to: string): Promise<TrendReport> => {
    const res = await get(`/v1/reports/trend?from=${from}&to=${to}`);
    expect(res.statusCode, res.body).toBe(200);
    return TrendReportSchema.parse(res.json());
  };
  const large = CASSIDYS_SPECIALTY.large; // 34.29
  const pan = CASSIDYS_CHEESE.large + 2 * CASSIDYS_ADD_ON.large; // 28.09
  const combosNet = 2 * large - 300;
  // The split pizza costs its dearer section, the Combination half (ADR-0011).
  const splitNet = large;
  const monday = combosNet + splitNet + 849;
  /** Wave R1: the refund figures every total and day carries; no refund here. */
  const noRefunds = (net: number) => ({
    refundCount: 0,
    refundCents: 0,
    netAfterRefundsCents: net,
  });

  it('totals and days count as the sales report, with the business-day cutoff', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(r.totals).toEqual({
      orders: 3,
      grossCents: 3 * large + 849,
      discountCents: 300,
      netCents: monday,
      ...noRefunds(monday),
    });
    expect(r.days).toEqual([
      { date: '2026-11-09', orders: 3, netCents: monday, ...noRefunds(monday) },
    ]);
    const sales = await new SalesReportStore(db).report(
      location,
      { from: '2026-11-08', to: '2026-11-10' },
      clock.now(),
    );
    const wide = await new TrendReportStore(db).report(
      location,
      { from: '2026-11-08', to: '2026-11-10' },
      clock.now(),
    );
    const { orders, grossCents, discountCents, netCents } = sales.totals;
    const { refundCount, refundCents, netAfterRefundsCents } = sales.totals;
    expect(wide.totals).toEqual({
      orders,
      grossCents,
      discountCents,
      netCents,
      refundCount,
      refundCents,
      netAfterRefundsCents,
    });
    expect(wide.days).toEqual([
      { date: '2026-11-08', orders: 1, netCents: pan, ...noRefunds(pan) },
      { date: '2026-11-09', orders: 3, netCents: monday, ...noRefunds(monday) },
      { date: '2026-11-10', orders: 1, netCents: 499, ...noRefunds(499) },
    ]);
  });

  it('downloads the days beside the days before as CSV, and its other tables (w53)', async () => {
    const dollars = (cents: number) => (cents / 100).toFixed(2);
    const days = await get('/v1/reports/trend/days.csv?from=2026-11-09&to=2026-11-10');
    expect(days.statusCode).toBe(200);
    expect(days.headers['content-disposition']).toBe(
      'attachment; filename="trend-days-2026-11-09-to-2026-11-10.csv"',
    );
    expect(days.body).toBe(
      // Wave R1: refunds and net after refunds appended (none here).
      'Date,Orders,Net,Date before,Orders before,Net before,' +
        'Refunds,Net after refunds,Refunds before,Net after refunds before\r\n' +
        `2026-11-09,3,${dollars(monday)},2026-11-07,0,0.00,0.00,${dollars(monday)},0.00,0.00\r\n` +
        `2026-11-10,1,4.99,2026-11-08,1,${dollars(pan)},0.00,4.99,0.00,${dollars(pan)}\r\n`,
    );
    for (const [file, head] of [
      ['categories', 'Menu category,Quantity,Net,Share %'],
      ['sizes', 'Pizza size,Quantity,Net,Share %'],
      ['toppings', 'Topping,Times,In a recipe,Charged'],
      ['busy', 'Weekday,Hour,Orders,Net'],
    ]) {
      const res = await get(`/v1/reports/trend/${file}.csv?from=2026-11-09&to=2026-11-09`);
      expect(res.statusCode, file).toBe(200);
      expect(res.body.split('\r\n')[0], file).toBe(head);
    }
    expect(
      (await get('/v1/reports/trend/days.csv?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect(
      (await get('/v1/reports/trend/hourly.csv?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
  });

  it('compares with the same number of days just before, empty days included', async () => {
    const r = await report('2026-11-09', '2026-11-10');
    expect(r.previous).toEqual({
      from: '2026-11-07',
      to: '2026-11-08',
      totals: { orders: 1, grossCents: pan, discountCents: 0, netCents: pan, ...noRefunds(pan) },
      days: [
        { date: '2026-11-07', orders: 0, netCents: 0, ...noRefunds(0) },
        { date: '2026-11-08', orders: 1, netCents: pan, ...noRefunds(pan) },
      ],
    });
  });

  it('sells by category and pizza size, adding up to the product mix', async () => {
    const r = await report('2026-11-09', '2026-11-10');
    // The split pizza is its line's item (Cheese Pizza: Build Your Own), as in the product mix.
    expect(r.categories.map((c) => [c.categoryId, c.name, c.quantity, c.netCents])).toEqual([
      ['specialty_pizza', 'Specialty Pizzas', 2, combosNet],
      ['pizza', 'Build Your Own Pizza', 1, splitNet],
      ['appetizers', 'Appetizers', 1, 849],
      ['drinks', 'Beverages', 1, 499],
    ]);
    const sales = await new SalesReportStore(db).report(
      location,
      { from: '2026-11-09', to: '2026-11-10' },
      clock.now(),
    );
    const mixNet = sales.productMix.reduce((s, p) => s + p.netCents, 0);
    expect(r.categories.reduce((s, c) => s + c.netCents, 0)).toBe(mixNet);
    expect(r.categories[0]?.shareBps).toBe(Math.round((combosNet * 10_000) / (monday + 499)));
    expect(r.sizes).toEqual([
      { name: 'Large', quantity: 3, netCents: combosNet + splitNet, shareBps: 10_000 },
    ]);
  });

  it('counts toppings portion-weighted, recipe toppings included, removals left out', async () => {
    const r = await report('2026-11-08', '2026-11-09');
    const row = (id: string) => r.toppings.find((t) => t.modifierId === id);
    // Two Combinations, the Combination half, the pan pizza's added pepperoni.
    expect(row('pepperoni')).toEqual({
      modifierId: 'pepperoni',
      name: 'Pepperoni',
      timesHundredths: 350,
      includedHundredths: 250,
      chargedCents: CASSIDYS_ADD_ON.large,
    });
    expect(row('salami')).toMatchObject({ timesHundredths: 250, includedHundredths: 250 });
    // Crusts are not toppings: neither the default regular nor the pan crust paid for.
    expect(row('crust_regular')).toBeUndefined();
    expect(row('crust_pan')).toBeUndefined();
    // The Hawaiian half: pineapple from its recipe, bacon swapped in, ham taken off.
    expect(row('pineapple')).toMatchObject({ timesHundredths: 50, includedHundredths: 50 });
    expect(row('bacon')).toMatchObject({ timesHundredths: 50, includedHundredths: 0 });
    expect(row('ham')).toBeUndefined();
    expect(r.toppings[0]?.modifierId).toBe('pepperoni');
    expect(r.toppings.length).toBeLessThanOrEqual(20);
  });

  it('lists toppings only: a default crust and a sauce choice are left out', async () => {
    // Thursday 2026-11-12: a Large Cheese Pizza on pesto sauce with pepperoni.
    const r = await report('2026-11-12', '2026-11-12');
    expect(r.totals.orders).toBe(1);
    expect(r.toppings).toEqual([
      {
        modifierId: 'pepperoni',
        name: 'Pepperoni',
        timesHundredths: 100,
        includedHundredths: 0,
        chargedCents: CASSIDYS_ADD_ON.large,
      },
    ]);
  });

  it('finds busy times by weekday and hour sent, in the shop time zone', async () => {
    const r = await report('2026-11-09', '2026-11-10');
    expect(r.busy).toEqual([
      { weekday: 1, hour: 18, orders: 2, netCents: combosNet + splitNet },
      // Sent on Tuesday at 3:30 AM, though it is Monday's business date.
      { weekday: 2, hour: 3, orders: 1, netCents: 849 },
      { weekday: 2, hour: 4, orders: 1, netCents: 499 },
    ]);
  });

  it('is empty, with zero days, for dates without orders', async () => {
    const r = await report('2026-10-01', '2026-10-02');
    expect(r.totals).toEqual({
      orders: 0,
      grossCents: 0,
      discountCents: 0,
      netCents: 0,
      ...noRefunds(0),
    });
    expect(r.days.map((d) => d.orders)).toEqual([0, 0]);
    expect(r.previous).toMatchObject({ from: '2026-09-29', to: '2026-09-30' });
    expect([r.categories, r.sizes, r.toppings, r.busy]).toEqual([[], [], [], []]);
  });

  it('leaves out another shop’s orders', async () => {
    const r = await new TrendReportStore(db).report(
      otherLocation,
      { from: '2026-11-09', to: '2026-11-09' },
      clock.now(),
    );
    expect(r.totals).toMatchObject({ orders: 1, netCents: large });
    expect(r.categories).toHaveLength(1);
  });

  it('is for managers, with the same range rules as the sales report', async () => {
    expect(
      (await get('/v1/reports/trend?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/trend?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/trend?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/trend?from=2026-11-09')).statusCode).toBe(400);
  });
});
