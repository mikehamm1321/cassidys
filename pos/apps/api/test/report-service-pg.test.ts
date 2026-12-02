import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SalesReportSchema,
  ServiceReportSchema,
  type OrderSnapshot,
  type ServiceReport,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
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
 * Wave 10: GET /v1/reports/service through the API. Real pickup orders on Cassidy's menu,
 * sent, fired, marked ready and picked up through the order routes on a fake clock, so the
 * times are the ones the hub stamps itself. Monday 2026-11-09, 6:30 PM in Watsonville.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('service report route (wave 10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `svc-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };

  async function step(o: OrderSnapshot, action: string): Promise<OrderSnapshot> {
    const res = await post(`/v1/orders/${o.id}/fulfillment`, {
      expectedRevision: o.revision,
      action,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
  }
  /** Sent and fired now; ready after `readyMin`; picked up `pickedMin` after it was fired. */
  async function pickup(readyMin: number, pickedMin?: number) {
    const start = clock.now().getTime();
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [sticks], couponCodes: [] },
    });
    expect(created.statusCode).toBe(201);
    let o = created.json<OrderSnapshot>();
    const sent = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(sent.statusCode).toBe(200);
    o = await step(sent.json<OrderSnapshot>(), 'FIRE');
    clock.set(new Date(start + readyMin * 60_000).toISOString());
    staff = await refreshLogins(app, staff);
    o = await step(o, 'READY');
    if (pickedMin !== undefined) {
      clock.set(new Date(start + pickedMin * 60_000).toISOString());
      staff = await refreshLogins(app, staff);
      await step(o, 'PICKED_UP');
    }
    clock.set(new Date(start).toISOString());
    staff = await refreshLogins(app, staff);
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_service'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'service_api',
        name: 'Service API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'service_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    await pickup(12, 20); // 6:30 PM: ready in 12 minutes, picked up at 20
    await pickup(8); // ready in 8, still on the shelf
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('reports kitchen and pickup times the hub stamped, in the sales report’s order count', async () => {
    const res = await get('/v1/reports/service?from=2026-11-09&to=2026-11-09');
    expect(res.statusCode).toBe(200);
    const report: ServiceReport = ServiceReportSchema.parse(res.json());
    // 8 and 12 minutes → median 10; 90th: 8 + 0.9 × 4 = 11.6.
    expect(report.kitchen).toMatchObject({
      orders: 2,
      medianSeconds: 600,
      p90Seconds: 696,
      notMeasured: 0,
    });
    expect(report.kitchen.byHour).toEqual([
      { hour: 18, orders: 2, medianSeconds: 600, p90Seconds: 696 },
    ]);
    expect(report.pickup).toEqual({
      orders: 1,
      medianSeconds: 1200,
      p90Seconds: 1200,
      notMeasured: 1,
    });
    expect(report.delivery).toBeNull();
    expect(report.drivers).toEqual([]);
    const sales = SalesReportSchema.parse(
      (await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09')).json(),
    );
    expect(report.kitchen.orders + report.kitchen.notMeasured).toBe(sales.totals.orders);
  });

  it('downloads the kitchen times and the drivers as CSV, in minutes (w53)', async () => {
    const kitchen = await get('/v1/reports/service/kitchen.csv?from=2026-11-09&to=2026-11-09');
    expect(kitchen.statusCode).toBe(200);
    expect(kitchen.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(kitchen.headers['content-disposition']).toBe(
      'attachment; filename="service-kitchen-2026-11-09-to-2026-11-09.csv"',
    );
    const lines = kitchen.body.split('\r\n');
    expect(lines[0]).toBe('Orders,Group,Measured,Median (min),9 in 10 within (min),Not measured');
    // 600 s = 10.0 min; 696 s = 11.6 min.
    expect(lines[1]).toBe('All,All orders,2,10.0,11.6,0');
    expect(lines).toContain('By hour sent,18:00,2,10.0,11.6,');
    const drivers = await get('/v1/reports/service/drivers.csv?from=2026-11-09&to=2026-11-09');
    expect(drivers.body).toBe(
      'Driver,Deliveries,On the road median (min),Door to door median (min)\r\n',
    );
    expect(
      (await get('/v1/reports/service/kitchen.csv?from=2026-11-09&to=2026-11-09', 'cashier'))
        .statusCode,
    ).toBe(403);
    expect(
      (await get('/v1/reports/service/kitchen.csv?from=2026-11-10&to=2026-11-09')).statusCode,
    ).toBe(400);
    expect(
      (await get('/v1/reports/service/tips.csv?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
  });

  it('is for managers: a cashier is refused, and bad ranges are refused', async () => {
    expect(
      (await get('/v1/reports/service?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/service?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/service?from=2025-01-01&to=2026-11-09')).statusCode).toBe(400);
    expect((await get('/v1/reports/service?from=2026-11-09')).statusCode).toBe(400);
  });
});
