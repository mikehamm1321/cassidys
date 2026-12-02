import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { SummaryReportSchema, type OrderSnapshot, type SummaryReport } from '@cassidys/contracts';
import {
  createDb,
  MenuStore,
  resetAndMigrate,
  SalesReportStore,
  SummaryReportStore,
  type Db,
} from '@cassidys/database';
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
 * Wave 16: the business summary through the hub, on orders the API priced from Cassidy's
 * menu (as the trend test makes them). Monday 2026-11-09, 6:30 PM: two Large Combinations
 * with $3.00 off, and a Large ½ Combination / ½ Hawaiian (priced as its dearer half, the
 * Combination, ADR-0011). Every figure is worked out by hand from the price list.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('business summary route (wave 16)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `summary-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function order(lines: object[], discountCents?: number): Promise<void> {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode, res.body).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (discountCents !== undefined) {
      const d = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'AMOUNT', cents: discountCents, reason: 'regular' },
            },
          },
        ],
      });
      expect(d.statusCode).toBe(200);
      o = d.json<OrderSnapshot>();
    }
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode, s.body).toBe(200);
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_summary'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'summary_api',
        name: 'summary_api',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'summary_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);

    await order(
      [{ itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] }],
      300,
    );
    await order([
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        modifiers: [],
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [] },
          ],
        },
      },
    ]);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const large = CASSIDYS_SPECIALTY.large; // 34.29
  const url = '/v1/reports/summary?from=2026-11-09&to=2026-11-09';

  it('serves the summary, its totals the sales report’s and its pizzas split by half', async () => {
    const res = await get(url);
    expect(res.statusCode, res.body).toBe(200);
    const r: SummaryReport = SummaryReportSchema.parse(res.json());
    const sales = await new SalesReportStore(db).report(
      location,
      { from: '2026-11-09', to: '2026-11-09' },
      clock.now(),
    );
    expect(r.totals).toEqual(sales.totals);
    expect(r.totals).toMatchObject({ orders: 2, netCents: 3 * large - 300 });
    // Combination: 2 whole + the left half = 30 twelfths; 65.58 + 17.15 (the odd cent).
    expect(r.specialties.map((p) => [p.itemId, p.unitsTwelfths, p.netCents])).toEqual([
      ['pizza_combination', 30, 2 * large - 300 + 1715],
      ['pizza_hawaiian', 6, 1714],
    ]);
    expect(r.hadPreviousSales).toBe(false);
    expect(r.figures.itemsPerOrderHundredths.now).toBe(150);
  });

  it('downloads each table as CSV, named for the dates', async () => {
    const channels = await get('/v1/reports/summary/channels.csv?from=2026-11-09&to=2026-11-09');
    expect(channels.statusCode).toBe(200);
    expect(channels.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(channels.headers['content-disposition']).toBe(
      'attachment; filename="channels-2026-11-09-to-2026-11-09.csv"',
    );
    // 99.87 over 2 orders = 49.935 → 49.94.
    expect(channels.body).toBe(
      'Channel,Orders,Net,Share %,Average ticket\r\n' +
        'Counter,2,99.87,100.00,49.94\r\n' +
        'Phone,0,0.00,0.00,0.00\r\n' +
        'AI phone,0,0.00,0.00,0.00\r\n' +
        'Web,0,0.00,0.00,0.00\r\n',
    );
    const pizzas = await get('/v1/reports/summary/specialties.csv?from=2026-11-09&to=2026-11-09');
    // 30 of 36 twelfths = 83.33%; 82.73 of 99.87 = 82.84%; 17.14 = 17.16%.
    expect(pizzas.body).toBe(
      'Pizza,Kind,Size,Pizzas,Pizzas %,Net,Net %\r\n' +
        'Combination,Specialty,All sizes,2.5,83.33,82.73,82.84\r\n' +
        'Combination,Specialty,Large,2.5,,82.73,\r\n' +
        'Hawaiian,Specialty,All sizes,0.5,16.67,17.14,17.16\r\n' +
        'Hawaiian,Specialty,Large,0.5,,17.14,\r\n',
    );
    for (const file of ['order-types', 'menu-groups', 'ingredients', 'items']) {
      const res = await get(`/v1/reports/summary/${file}.csv?from=2026-11-09&to=2026-11-09`);
      expect(res.statusCode, file).toBe(200);
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="${file}-2026-11-09-to-2026-11-09.csv"`,
      );
    }
    const items = await get('/v1/reports/summary/items.csv?from=2026-11-09&to=2026-11-09');
    expect(items.body.split('\r\n')[0]).toBe('Item,Size,Units,Units %,Gross,Discounts,Net,Net %');
    const toppings = await get('/v1/reports/summary/ingredients.csv?from=2026-11-09&to=2026-11-09');
    // Pepperoni: 2 Combinations and the Combination half, all from the recipe, so nothing
    // charged for it (RPT-S2's Charged column, added at the end).
    expect(toppings.body).toContain('Pepperoni,2.5,2.5,0,0,0,0,0.00\r\n');
    expect(toppings.body).toContain('Ham,0.5,0.5,0,0,0,0,0.00\r\n');
  });

  it('downloads the dayparts and the coupons (w53)', async () => {
    // Both orders were sent at 6:30 PM: dinner. 99.87 over 2 = 49.935 → 49.94.
    const dayparts = await get('/v1/reports/summary/dayparts.csv?from=2026-11-09&to=2026-11-09');
    expect(dayparts.statusCode).toBe(200);
    expect(dayparts.body).toBe(
      'Part of the day,From,To,Orders,Net,Share %,Average ticket\r\n' +
        'Before lunch,04:00,11:00,0,0.00,0.00,0.00\r\n' +
        'Lunch,11:00,14:00,0,0.00,0.00,0.00\r\n' +
        'Afternoon,14:00,17:00,0,0.00,0.00,0.00\r\n' +
        'Dinner,17:00,21:00,2,99.87,100.00,49.94\r\n' +
        'Late,21:00,04:00,0,0.00,0.00,0.00\r\n',
    );
    // The $3.00 off the two Combinations: that order 65.58; the other 34.29.
    const coupons = await get('/v1/reports/summary/coupons.csv?from=2026-11-09&to=2026-11-09');
    expect(coupons.body).toBe(
      'Coupon or discount,Kind,Times used,Orders,Discount given,Net sales of those orders,' +
        'Average ticket with it,Average ticket without it\r\n' +
        `Manual discount (regular),Manual,1,1,3.00,${((2 * large - 300) / 100).toFixed(2)},` +
        `${((2 * large - 300) / 100).toFixed(2)},${(large / 100).toFixed(2)}\r\n`,
    );
  });

  it('builds only the part a CSV is made from (w53)', async () => {
    const spy = vi.spyOn(SummaryReportStore.prototype, 'report');
    try {
      for (const [file, part] of [
        ['channels', 'channels'],
        ['order-types', 'channels'],
        ['menu-groups', 'groups'],
        ['specialties', 'specialties'],
        ['ingredients', 'ingredients'],
        ['items', 'items'],
        ['dayparts', 'dayparts'],
        ['coupons', 'coupons'],
      ] as const) {
        spy.mockClear();
        const res = await get(`/v1/reports/summary/${file}.csv?from=2026-11-09&to=2026-11-09`);
        expect(res.statusCode, file).toBe(200);
        expect(spy, file).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]?.[3], file).toEqual([part]);
      }
      // The page itself builds everything.
      spy.mockClear();
      await get(url);
      expect(spy.mock.calls[0]?.[3]).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('is for managers, with the same range rules as the sales report', async () => {
    expect((await get(url, 'cashier')).statusCode).toBe(403);
    expect(
      (await get('/v1/reports/summary/items.csv?from=2026-11-09&to=2026-11-09', 'cashier'))
        .statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/summary?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/summary?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/summary?from=2026-11-09')).statusCode).toBe(400);
    expect(
      (await get('/v1/reports/summary/hourly.csv?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
    expect(
      (await get('/v1/reports/summary/items.json?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
  });
});
