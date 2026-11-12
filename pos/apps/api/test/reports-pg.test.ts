import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SalesReportSchema,
  DailyClosePreviewSchema,
  type OrderSnapshot,
  type SalesReport,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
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
 * M9-T07: sales reports (product mix, discounts, hourly, channels) with CSV export. Real
 * orders made through the API on Cassidy's menu; every expected number is worked out by
 * hand from the price list. Counted: sent orders of the business dates asked for, not
 * drafts, not cancelled orders.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('sales reports (M9-T07)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Sunday 6:30 PM in Watsonville (PST, UTC−8): business date 2026-11-08.
  const clock = fakeClock('2026-11-09T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `rep-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'owner' | 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  const combo = { itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] };
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };
  const coke = {
    itemId: 'soda_2l',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'coke' }],
  };

  async function order(
    channel: 'COUNTER' | 'PHONE',
    lines: object[],
    opts: { submit?: boolean; discountCents?: number } = {},
  ): Promise<OrderSnapshot> {
    const res = await post('/v1/orders', {
      channel,
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (opts.discountCents !== undefined) {
      const d = await post(`/v1/orders/${o.id}/revise`, {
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
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode).toBe(200);
    return s.json<OrderSnapshot>();
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_reports'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'reports_api',
        name: 'Reports API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'reports_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Sunday 2026-11-08: one counter order (the day before the range).
    await order('COUNTER', [sticks]);

    // Monday 2026-11-09, 6:30 PM: A (counter, $3 off) and B (phone); a draft never sent;
    // an order sent and then cancelled.
    clock.set('2026-11-10T02:30:00Z');
    staff = await refreshLogins(app, staff);
    await order('COUNTER', [combo], { discountCents: 300 });
    await order('PHONE', [sticks, coke]);
    await order('COUNTER', [combo], { submit: false });
    const cancelled = await order('COUNTER', [sticks]);
    const c = await post(`/v1/orders/${cancelled.id}/cancel`, {
      expectedRevision: cancelled.revision,
      reason: 'customer left',
    });
    expect(c.statusCode).toBe(200);

    // 7:05 PM: C (counter, one Large Combination).
    clock.set('2026-11-10T03:05:00Z');
    staff = await refreshLogins(app, staff);
    await order('COUNTER', [{ ...combo, quantity: 1 }]);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const report = async (from: string, to: string): Promise<SalesReport> => {
    const res = await get(`/v1/reports/sales?from=${from}&to=${to}`);
    expect(res.statusCode).toBe(200);
    return SalesReportSchema.parse(res.json());
  };
  const large = CASSIDYS_SPECIALTY.large; // 3429

  it('totals only sent, not cancelled orders of the business dates asked for', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(r).toMatchObject({
      from: '2026-11-09',
      to: '2026-11-09',
      timeZone: 'America/Los_Angeles',
    });
    // A: 2 × 34.29 − 3.00; B: 8.49 + 4.99; C: 34.29.
    expect(r.totals).toMatchObject({
      orders: 3,
      grossCents: 2 * large + 849 + 499 + large,
      discountCents: 300,
      netCents: 2 * large + 849 + 499 + large - 300,
    });
    expect(r.totals.taxCents).toBeGreaterThan(0);
    const both = await report('2026-11-08', '2026-11-09');
    expect(both.totals.orders).toBe(4);
    expect(both.totals.grossCents).toBe(r.totals.grossCents + 849);
  });

  it('product mix: quantity, gross, discount and net per item and size, best sellers first', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(
      r.productMix.map((p) => [
        p.itemName,
        p.variantName,
        p.quantity,
        p.grossCents,
        p.discountCents,
        p.netCents,
      ]),
    ).toEqual([
      ['Combination', 'Large', 3, 3 * large, 300, 3 * large - 300],
      ['Bread Sticks', 'Regular', 1, 849, 0, 849],
      ['2 Liter Soda', 'Regular', 1, 499, 0, 499],
    ]);
    // Share of net sales, in basis points, adds up to the whole.
    expect(r.productMix.reduce((s, p) => s + p.shareBps, 0)).toBeGreaterThanOrEqual(9998);
  });

  it('discounts by kind and label, with how often they were used', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(r.discounts).toHaveLength(1);
    expect(r.discounts[0]).toMatchObject({ kind: 'MANUAL', uses: 1, orders: 1, cents: 300 });
  });

  it('hourly sales by the hour each order was sent, in the shop’s time zone', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(r.hourly).toHaveLength(24);
    expect(r.hourly.filter((h) => h.orders > 0)).toEqual([
      { hour: 18, orders: 2, netCents: 2 * large - 300 + 849 + 499 },
      { hour: 19, orders: 1, netCents: large },
    ]);
  });

  it('channels and order types with the average ticket', async () => {
    const r = await report('2026-11-09', '2026-11-09');
    expect(r.channels).toEqual([
      // (6558 + 3429) / 2 = 4993.5, rounded half up.
      {
        channel: 'COUNTER',
        fulfillmentType: 'PICKUP',
        orders: 2,
        netCents: 2 * large - 300 + large,
        averageCents: 4994,
      },
      {
        channel: 'PHONE',
        fulfillmentType: 'PICKUP',
        orders: 1,
        netCents: 849 + 499,
        averageCents: 1348,
      },
    ]);
  });

  it('daily close preview uses the hub business date and is restricted to managers', async () => {
    const res = await get('/v1/reports/daily-close');
    expect(res.statusCode).toBe(200);
    const r = DailyClosePreviewSchema.parse(res.json());
    expect(r.businessDate).toBe('2026-11-09');
    expect(r.status).toBe('PREVIEW');
    expect(r.periodStart).toBe('2026-11-09T12:00:00.000Z');
    expect(r.totals.sales).toMatchObject({
      orders: 3,
      grossCents: 11635,
      discountCents: 300,
      netCents: 11335,
      averageCents: 3778,
      voidedOrders: 1,
    });
    expect(r.totals.tenders.shopNetCents).toBe(0);
    expect((await get('/v1/reports/daily-close?date=2026-11-08')).statusCode).toBe(200);
    expect((await get('/v1/reports/daily-close', 'cashier')).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/v1/reports/daily-close' })).statusCode).toBe(
      401,
    );
    for (const query of ['date=2026-02-30', 'date=2026-11-10', 'date=2026-11-09&locationId=other'])
      expect((await get(`/v1/reports/daily-close?${query}`)).statusCode).toBe(400);
  });

  it('exports each section as CSV in dollars', async () => {
    const res = await get('/v1/reports/sales/product-mix.csv?from=2026-11-09&to=2026-11-09');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="product-mix-2026-11-09-to-2026-11-09.csv"',
    );
    const rows = res.body.trim().split('\r\n');
    expect(rows[0]).toBe('Item,Size,Quantity,Gross,Discounts,Net,Share %');
    expect(rows[1]).toBe('Combination,Large,3,102.87,3.00,99.87,88.11');
    for (const section of ['discounts', 'hourly', 'channels'])
      expect(
        (await get(`/v1/reports/sales/${section}.csv?from=2026-11-09&to=2026-11-09`)).statusCode,
      ).toBe(200);
  });

  it('is for managers: a cashier is refused, and bad ranges are refused', async () => {
    expect(
      (await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/sales?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/sales?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect(
      (await get('/v1/reports/sales/nonsense.csv?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
  });
});
