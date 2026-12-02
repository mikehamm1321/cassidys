import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayReviewSchema,
  HourlyReportSchema,
  SummaryReportSchema,
  TillReportSchema,
  TillSchema,
  type OrderSnapshot,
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
 * RPT-S1 to S4 through the hub (owner, 2026-12-01, the SelbySoft report's sections). One order
 * the API prices from Cassidy's menu: Monday 2026-11-09, 6:30 PM, two Large Combinations with
 * $3.00 off (2 × 34.29 − 3.00 = 65.58), pickup. The engine puts the regular crust on each as
 * the crust group's default.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('SelbySoft parity routes: summary splits, hour by hour, the till', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const send = (
    method: 'POST' | 'PUT',
    url: string,
    payload: object,
    who: 'manager' | 'cashier' = 'manager',
    key = `selbysoft-${String(++n)}`,
  ) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, 'idempotency-key': key },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const net = 2 * CASSIDYS_SPECIALTY.large - 300;
  const day = 'from=2026-11-09&to=2026-11-09';

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_selbysoft'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'selbysoft_api',
        name: 'selbysoft_api',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'selbysoft_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);
    const res = await send('POST', '/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] }],
        couponCodes: [],
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    let o = res.json<OrderSnapshot>();
    const d = await send('POST', `/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        {
          type: 'AdjustmentApplied',
          adjustment: {
            kind: 'MANUAL',
            discount: { kind: 'AMOUNT', cents: 300, reason: 'regular' },
          },
        },
      ],
    });
    expect(d.statusCode, d.body).toBe(200);
    o = d.json<OrderSnapshot>();
    const s = await send('POST', `/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode, s.body).toBe(200);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('splits the menu group by order type and size, and lists the crust as a default', async () => {
    const res = await get(`/v1/reports/summary?${day}`);
    expect(res.statusCode, res.body).toBe(200);
    const r = SummaryReportSchema.parse(res.json());
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({
      name: 'Specialty Pizzas',
      units: 2,
      netCents: net,
      averagePriceCents: net / 2,
      sizes: [{ key: 'size:large', name: 'Large', units: 2, netCents: net }],
    });
    expect(r.groups[0]?.byType?.map((t) => [t.fulfillmentType, t.units, t.netCents])).toEqual([
      ['PICKUP', 2, net],
      ['DELIVERY', 0, 0],
      ['DINE_IN', 0, 0],
    ]);
    expect(r.choices).toEqual([
      {
        modifierId: 'crust_regular',
        name: 'Regular crust',
        timesTwelfths: 24,
        defaultTwelfths: 24,
        removedTwelfths: 0,
        chargedCents: 0,
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            timesTwelfths: 24,
            chargedCents: 0,
            sizes: [{ key: 'size:large', name: 'Large', timesTwelfths: 24, chargedCents: 0 }],
          },
        ],
      },
    ]);
  });

  it('downloads the new summary tables as CSV', async () => {
    const csv = async (file: string) => {
      const res = await get(`/v1/reports/summary/${file}.csv?${day}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.body;
    };
    // 65.58 over 2 = 32.79.
    expect(await csv('menu-group-types')).toBe(
      'Menu group,Order type,Units,Units % of group,Net,Net % of group,Average price\r\n' +
        'Specialty Pizzas,Pickup,2,100.00,65.58,100.00,32.79\r\n' +
        'Specialty Pizzas,Delivery,0,0.00,0.00,0.00,0.00\r\n' +
        'Specialty Pizzas,Dine-in,0,0.00,0.00,0.00,0.00\r\n',
    );
    expect(await csv('menu-group-sizes')).toBe(
      'Menu group,Size,Units,Units % of group,Net,Net % of group,Average price\r\n' +
        'Specialty Pizzas,Large,2,100.00,65.58,100.00,32.79\r\n',
    );
    expect(await csv('choices')).toBe(
      'Ingredient,Kind,Menu group,Size,Times,Charged\r\n' +
        'Regular crust,Choice,Specialty Pizzas,Large,2,0.00\r\n',
    );
    const toppings = (await csv('ingredient-sizes')).split('\r\n');
    expect(toppings[0]).toBe('Ingredient,Kind,Menu group,Size,Times,Charged');
    expect(toppings).toContain('Pepperoni,Topping,Specialty Pizzas,Large,2,0.00');
    expect((await csv('ingredients')).split('\r\n')[0]).toBe(
      'Topping,Times,In a recipe,Added by the customer,Extra,Light,Removed,Charged',
    );
  });

  it('serves the day hour by hour, with its CSV', async () => {
    const res = await get(`/v1/reports/hourly?${day}`);
    expect(res.statusCode, res.body).toBe(200);
    const r = HourlyReportSchema.parse(res.json());
    expect(r.totals).toEqual({ orders: 1, netCents: net });
    // Sent at 6:30 PM: the second half of the 6 PM hour.
    expect(r.hours).toEqual([
      {
        hour: 18,
        orders: 1,
        netCents: net,
        shareBps: 10000,
        first: { count: 0, netCents: 0 },
        second: { count: 1, netCents: net },
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            fulfillmentType: 'PICKUP',
            units: 2,
            netCents: net,
            unitShareBps: 10000,
            first: { count: 0, netCents: 0 },
            second: { count: 2, netCents: net },
          },
        ],
        tickets: [
          {
            fulfillmentType: 'PICKUP',
            orders: 1,
            netCents: net,
            averageCents: net,
            first: { count: 0, netCents: 0 },
            second: { count: 1, netCents: net },
          },
        ],
      },
    ]);
    const groups = await get(`/v1/reports/hourly/groups.csv?${day}`);
    expect(groups.headers['content-disposition']).toBe(
      'attachment; filename="hourly-groups-2026-11-09-to-2026-11-09.csv"',
    );
    expect(groups.body).toBe(
      'Hour,Menu group,Order type,Units,Net,Units % of group,1st half units,1st half net,2nd half units,2nd half net\r\n' +
        '6:00 PM,Specialty Pizzas,Pickup,2,65.58,100.00,0,0.00,2,65.58\r\n',
    );
    const tickets = await get(`/v1/reports/hourly/tickets.csv?${day}`);
    expect(tickets.body).toBe(
      'Hour,Order type,Orders,Net,Average ticket,% of net sales,1st half orders,1st half net,2nd half orders,2nd half net\r\n' +
        '6:00 PM,Pickup,1,65.58,65.58,,0,0.00,1,65.58\r\n' +
        '6:00 PM,All,1,65.58,,100.00,0,0.00,1,65.58\r\n',
    );
  });

  it('is for managers, with the range rules of every report', async () => {
    expect((await get(`/v1/reports/hourly?${day}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/till?${day}`, 'cashier')).statusCode).toBe(403);
    expect((await get('/v1/reports/hourly?from=2026-11-09&to=2026-11-08')).statusCode).toBe(400);
    expect((await get('/v1/reports/hourly?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect((await get(`/v1/reports/hourly/other.csv?${day}`)).statusCode).toBe(404);
  });

  it('records the till, replays a retried save and shows it on the close and the report', async () => {
    const body = {
      businessDate: '2026-11-09',
      openingCents: 20000,
      closingCents: 21500,
      expectedVersion: 0,
    };
    expect((await send('PUT', '/v1/business-days/till', body, 'cashier')).statusCode).toBe(403);
    const first = await send('PUT', '/v1/business-days/till', body, 'manager', 'till-once');
    expect(first.statusCode, first.body).toBe(200);
    expect(TillSchema.parse(first.json())).toMatchObject({ differenceCents: 1500, version: 1 });
    // The same request again (a lost answer): the first answer, not "someone else saved it".
    const again = await send('PUT', '/v1/business-days/till', body, 'manager', 'till-once');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    // A new save over the old version is refused.
    const stale = await send('PUT', '/v1/business-days/till', body);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'TILL_CHANGED' } });
    // Tomorrow (the hub's business day is Monday) is refused.
    const future = await send('PUT', '/v1/business-days/till', {
      ...body,
      businessDate: '2026-11-10',
    });
    expect(future.statusCode).toBe(400);
    expect(future.json()).toMatchObject({ error: { code: 'TILL_FUTURE_DAY' } });

    const review = BusinessDayReviewSchema.parse(
      (await get('/v1/business-days/review?date=2026-11-09')).json(),
    );
    expect(review.till?.saved).toMatchObject({ openingCents: 20000, closingCents: 21500 });
    const report = TillReportSchema.parse((await get(`/v1/reports/till?${day}`)).json());
    expect(report.days.map((d) => [d.businessDate, d.differenceCents, d.closed])).toEqual([
      ['2026-11-09', 1500, false],
    ]);
    expect(report.differenceCents).toBe(1500);
  });
});
