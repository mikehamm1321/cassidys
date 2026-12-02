import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  OperationsReportSchema,
  SalesReportSchema,
  type OperationsReport,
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
 * Wave 10: GET /v1/reports/operations through the real routes: who sent each order (the
 * cashier), who cancelled (the manager) and why, as the fixed button or "Other"; the same
 * orders and net sales as the sales report; managers only.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('operations report route (wave 10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 6:30 PM in Watsonville (PST): business date 2026-11-09.
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object, who: 'manager' | 'cashier') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `ops-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'owner' | 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };
  const combo = { itemId: 'pizza_combination', variantId: 'large', quantity: 1, modifiers: [] };

  async function sent(lines: object[]): Promise<OrderSnapshot> {
    const res = await post(
      '/v1/orders',
      {
        channel: 'COUNTER',
        customer: await defaultCustomer(db, location, staff),
        fulfillment: { type: 'PICKUP' },
        cart: { lines, couponCodes: [] },
      },
      'cashier',
    );
    expect(res.statusCode).toBe(201);
    const o = res.json<OrderSnapshot>();
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision }, 'cashier');
    expect(s.statusCode).toBe(200);
    return s.json<OrderSnapshot>();
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_ops'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'report_ops_api',
        name: 'Operations API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'report_ops_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);

    await sent([combo]);
    await sent([sticks]);
    const fixed = await sent([sticks]);
    expect(
      (
        await post(
          `/v1/orders/${fixed.id}/cancel`,
          { expectedRevision: fixed.revision, reason: 'Duplicate order' },
          'manager',
        )
      ).statusCode,
    ).toBe(200);
    const typed = await sent([combo]);
    expect(
      (
        await post(
          `/v1/orders/${typed.id}/cancel`,
          { expectedRevision: typed.revision, reason: 'Mrs Lopez called back' },
          'manager',
        )
      ).statusCode,
    ).toBe(200);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const report = async (from: string, to = from): Promise<OperationsReport> => {
    const res = await get(`/v1/reports/operations?from=${from}&to=${to}`);
    expect(res.statusCode).toBe(200);
    return OperationsReportSchema.parse(res.json());
  };

  it('names who sent and who cancelled, with the fixed reasons only', async () => {
    const r = await report('2026-11-09');
    const large = CASSIDYS_SPECIALTY.large;
    expect(r.employees.map((e) => [e.name, e.orders, e.cancelledCount])).toEqual([
      ['Cashier', 2, 0],
      ['Manager', 0, 2],
    ]);
    expect(r.employees[0]?.netCents).toBe(large + 849);
    expect(r.cancellations).toMatchObject({ count: 2, sentOrders: 4, shareBps: 5000 });
    expect(r.cancellations.byReason.map((x) => [x.label, x.count])).toEqual([
      ['Other', 1],
      ['Duplicate order', 1],
    ]);
    expect(r.cancellations.cents).toBeGreaterThan(large + 849); // totals include tax
    expect(JSON.stringify(r)).not.toContain('Lopez');
    const sales = SalesReportSchema.parse(
      (await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09')).json(),
    );
    expect(r.employeeTotals.orders).toBe(sales.totals.orders);
    expect(r.employeeTotals.netCents).toBe(sales.totals.netCents);
    expect((await report('2026-11-10')).employees).toEqual([]);
  });

  it('downloads the employees and how customers paid as CSV (w53)', async () => {
    const r = await report('2026-11-09');
    const employees = await get(
      '/v1/reports/operations/employees.csv?from=2026-11-09&to=2026-11-09',
    );
    expect(employees.statusCode).toBe(200);
    expect(employees.headers['content-disposition']).toBe(
      'attachment; filename="operations-employees-2026-11-09-to-2026-11-09.csv"',
    );
    const lines = employees.body.split('\r\n');
    expect(lines[0]).toBe(
      'Employee,Orders,Net,Average ticket,Discounts,Discounts given,Cancelled,' +
        'Cancelled amount,Payments undone,Undone amount,Refunds,Refunded,No Sale,' +
        // Wave R1: appended.
        'Net after refunds',
    );
    expect(lines.slice(1, -1).map((l) => l.split(',').slice(0, 3))).toEqual(
      r.employees.map((e) => [e.name, String(e.orders), (e.netCents / 100).toFixed(2)]),
    );
    const tenders = await get('/v1/reports/operations/tenders.csv?from=2026-11-09&to=2026-11-09');
    expect(tenders.body.split('\r\n')[0]).toBe('Paid by,Payments,Amount,Share %');
    expect(tenders.body).toContain('Cash,');
    expect(
      (await get('/v1/reports/operations/employees.csv?from=2026-11-09&to=2026-11-09', 'cashier'))
        .statusCode,
    ).toBe(403);
  });

  it('is for managers and the owner only, over at most 366 days', async () => {
    expect(
      (await get('/v1/reports/operations?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect(
      (await get('/v1/reports/operations?from=2026-11-09&to=2026-11-09', 'owner')).statusCode,
    ).toBe(200);
    const after = await get('/v1/reports/operations?from=2026-11-10&to=2026-11-09');
    expect(after.statusCode).toBe(400);
    expect(after.json<{ error: { code: string } }>().error.code).toBe('REPORT_RANGE_INVALID');
    expect((await get('/v1/reports/operations?from=2025-01-01&to=2026-11-09')).statusCode).toBe(
      400,
    );
    expect((await get('/v1/reports/operations?from=2026-11-09')).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/reports/operations?from=2026-11-09&to=2026-11-09',
        })
      ).statusCode,
    ).toBe(401);
  });
});
