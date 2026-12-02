import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CustomersReportSchema, type OrderSnapshot, type SalesReport } from '@cassidys/contracts';
import { createDb, CustomerStore, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Wave 10: GET /v1/reports/customers through the API, with real orders on Cassidy's menu.
 * It names customers, so it needs REPORTS_VIEW and CUSTOMER_VIEW; it writes nothing (not
 * even an audit row: customer search and profile reads are not audited), and it carries
 * only an id, a name and figures for each customer.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customers report API (wave 10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, customerId: string;
  // Monday 2026-11-09, 6:30 PM in Watsonville (PST).
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `repc-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'owner' | 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };
  const url = '/v1/reports/customers?from=2026-11-09&to=2026-11-09';

  async function order(customer?: { customerId: string; customerVersion: number }) {
    const res = await post('/v1/orders', {
      // Q-67: a staff phone order is sent only with a customer; the order with no customer
      // file is a marketplace one, which brings its own contact.
      channel: customer === undefined ? 'MARKETPLACE' : 'PHONE',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [sticks], couponCodes: [] },
    });
    expect(res.statusCode).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (customer !== undefined) {
      const s = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [{ type: 'CustomerSelected', selection: customer }],
      });
      expect(s.statusCode).toBe(200);
      o = s.json<OrderSnapshot>();
    }
    const sent = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(sent.statusCode).toBe(200);
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_customers'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'report_customers_api',
        name: 'Customers report API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'report_customers_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    customerId = systemIdGen.next();
    const crm = new CustomerStore(db, clock, systemIdGen);
    await crm.save({
      id: customerId,
      locationId: location,
      expectedVersion: 0,
      key: 'fixture',
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Synthetic regular',
        notes: 'Private CRM note',
        flags: ['VIP'],
        phones: [{ id: systemIdGen.next(), label: 'Home', number: '+18315550100', primary: true }],
        addresses: [],
      },
    });
    const saved = await crm.get(location, customerId);
    if (!saved) throw new Error('Missing synthetic customer');
    staff = await refreshLogins(app, staff);
    await order({ customerId, customerVersion: saved.version });
    await order({ customerId, customerVersion: saved.version });
    await order();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('reports the customer by id and name only, agreeing with the sales report', async () => {
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    const r = CustomersReportSchema.parse(res.json());
    const sales = (
      await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09')
    ).json<SalesReport>();
    expect(r.summary).toMatchObject({
      knownOrders: 2,
      otherOrders: 1,
      customers: 1,
      newCustomers: 1,
      returningCustomers: 0,
      repeatRateBps: 0,
      ordersPerCustomerHundredths: 200,
    });
    expect(r.summary.knownOrders + r.summary.otherOrders).toBe(sales.totals.orders);
    expect(r.summary.knownNetCents + r.summary.otherNetCents).toBe(sales.totals.netCents);
    expect(r.top).toEqual([
      {
        customerId,
        name: 'Synthetic regular',
        orders: 2,
        netCents: r.summary.knownNetCents,
        lastOrderDate: '2026-11-09',
      },
    ]);
    expect(r.frequency).toEqual({ once: 0, twice: 1, threeToFour: 0, fivePlus: 0 });
    expect(r.lapsed).toBeNull();
    for (const secret of ['8315550100', 'Private CRM note', 'VIP'])
      expect(res.body).not.toContain(secret);
  });

  it('downloads the best customers as CSV, names only, with the same checks (w53)', async () => {
    const r = CustomersReportSchema.parse((await get(url)).json());
    const csv = '/v1/reports/customers/top.csv?from=2026-11-09&to=2026-11-09';
    const top = await get(csv);
    expect(top.statusCode).toBe(200);
    expect(top.headers['content-disposition']).toBe(
      'attachment; filename="customers-top-2026-11-09-to-2026-11-09.csv"',
    );
    expect(top.body).toBe(
      'Customer,Orders,Net,Last order\r\n' +
        `Synthetic regular,2,${(r.summary.knownNetCents / 100).toFixed(2)},2026-11-09\r\n`,
    );
    for (const secret of ['8315550100', 'Private CRM note', 'VIP'])
      expect(top.body).not.toContain(secret);
    // A one-day range has no stopped regulars: the header only.
    const lapsed = await get('/v1/reports/customers/lapsed.csv?from=2026-11-09&to=2026-11-09');
    expect(lapsed.body).toBe('Customer,Orders in the 90 days before,Last order\r\n');
    expect((await get(csv, 'cashier')).statusCode).toBe(403);
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('roles')
      .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== 'CUSTOMER_VIEW')) })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      const denied = await get(csv);
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain('Synthetic');
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
  });

  it('writes nothing, not even an audit row', async () => {
    const count = async () =>
      Number(
        (
          await db
            .selectFrom('audit_logs')
            .select((eb) => eb.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      );
    const before = await count();
    expect((await get(url)).statusCode).toBe(200);
    expect(await count()).toBe(before);
  });

  it('needs reports and customer access: each missing one is refused', async () => {
    expect((await get(url, 'cashier')).statusCode).toBe(403);
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('roles')
      .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== 'CUSTOMER_VIEW')) })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      const denied = await get(url);
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ error: { code: 'PERMISSION_DENIED' } });
      expect(denied.body).not.toContain('Synthetic');
      // The sales report itself is still open to them.
      expect((await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09')).statusCode).toBe(200);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
    expect((await get(url, 'owner')).statusCode).toBe(200);
  });

  it('refuses a backwards, an over-long or a malformed range', async () => {
    for (const q of [
      'from=2026-11-09&to=2026-11-08',
      'from=2025-11-01&to=2026-11-09',
      'from=2026-11-09',
      'from=2026-11-09&to=2026-11-09&extra=1',
    ])
      expect((await get(`/v1/reports/customers?${q}`)).statusCode).toBe(400);
  });
});
