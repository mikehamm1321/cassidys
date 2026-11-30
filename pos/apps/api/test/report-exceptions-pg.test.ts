import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ExceptionsReportSchema,
  SalesReportSchema,
  type ExceptionsReport,
  type OrderSnapshot,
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
 * RPT-R4: GET /v1/reports/exceptions through the real routes, on orders priced by the hub
 * from Cassidy's menu. Bread Sticks are $8.49 (cassidys-menu.ts): every amount below is a
 * number of them. Managers and the owner only, at most 366 days, CSV with the formula guard.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('exceptions report route (RPT-R4)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 6:30 PM in Watsonville (PST): business date 2026-11-09.
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  let sent: OrderSnapshot;
  const post = (url: string, payload: object, who: 'manager' | 'cashier') =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `exc-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'owner' | 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const sticks = (lineId: string, quantity: number) => ({
    lineId,
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity,
    modifiers: [],
  });
  const combo = {
    lineId: 'a',
    itemId: 'pizza_combination',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
  };
  const ok = async (res: ReturnType<typeof post>) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(200);
    return r.json<OrderSnapshot>();
  };
  const revise = (o: OrderSnapshot, events: object[], who: 'manager' | 'cashier') =>
    ok(post(`/v1/orders/${o.id}/revise`, { expectedRevision: o.revision, events }, who));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_exceptions'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'report_exceptions_api',
        name: 'Exceptions API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'report_exceptions_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    staff = await refreshLogins(app, staff);

    // The cashier sends a large Combination and 2 Bread Sticks, then the kitchen gets it.
    const draft = await post(
      '/v1/orders',
      {
        channel: 'COUNTER',
        customer: await defaultCustomer(db, location, staff),
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [combo, sticks('b', 2)], couponCodes: [] },
      },
      'cashier',
    );
    expect(draft.statusCode, draft.body).toBe(201);
    let o = draft.json<OrderSnapshot>();
    o = await ok(post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision }, 'cashier'));
    o = await ok(
      post(
        `/v1/orders/${o.id}/fulfillment`,
        { expectedRevision: o.revision, action: 'FIRE' },
        'cashier',
      ),
    );
    expect(o.fulfillmentStatus).toBe('IN_PRODUCTION');
    // 1. The manager lowers the sticks to 1: one Bread Sticks ($8.49) off.
    o = await revise(o, [{ type: 'LineChanged', lineId: 'b', line: sticks('b', 1) }], 'manager');
    // 2. The cashier adds another Bread Sticks: an addition, not listed.
    o = await revise(o, [{ type: 'LineAdded', line: sticks('c', 1) }], 'cashier');
    // 3. The manager removes it with a typed reason: $8.49 off; the text is never shown.
    o = await revise(
      o,
      [{ type: 'LineVoided', lineId: 'c', reason: 'Mrs Lopez changed her mind' }],
      'manager',
    );
    sent = o;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const report = async (from: string, to = from): Promise<ExceptionsReport> => {
    const res = await get(`/v1/reports/exceptions?from=${from}&to=${to}`);
    expect(res.statusCode, res.body).toBe(200);
    return ExceptionsReportSchema.parse(res.json());
  };

  it('lists the changes made after the kitchen got the order, by who made them', async () => {
    const r = await report('2026-11-09');
    expect(r.label).toBe('TO_REVIEW');
    expect(
      r.rows.map((x) => [
        x.kind,
        x.orderNumber,
        x.employee.name,
        x.amountCents,
        x.reason,
        x.detail,
      ]),
    ).toEqual([
      ['CHANGED_AFTER_KITCHEN', sent.displayNumber, 'Manager', 849, null, 'Quantity lowered'],
      ['CHANGED_AFTER_KITCHEN', sent.displayNumber, 'Manager', 849, null, 'Line removed'],
    ]);
    expect(r.rows.every((x) => x.orderId === sent.id && x.businessDate === '2026-11-09')).toBe(
      true,
    );
    expect(r.totals.find((t) => t.kind === 'CHANGED_AFTER_KITCHEN')).toEqual({
      kind: 'CHANGED_AFTER_KITCHEN',
      count: 2,
      amountCents: 1698,
    });
    // Orders follow the sales report: the cashier took the one order; the manager took none
    // (a rate of nothing). Nobody has 20 orders: no median, nobody above usual.
    const sales = SalesReportSchema.parse(
      (await get('/v1/reports/sales?from=2026-11-09&to=2026-11-09')).json(),
    );
    expect(sales.totals.orders).toBe(1);
    expect(r.employees.map((e) => [e.name, e.orders])).toEqual([
      ['Cashier', 1],
      ['Manager', 0],
    ]);
    const changed = r.employees
      .find((e) => e.name === 'Manager')
      ?.kinds.find((k) => k.kind === 'CHANGED_AFTER_KITCHEN');
    expect(changed).toEqual({
      kind: 'CHANGED_AFTER_KITCHEN',
      count: 2,
      ratePer100Hundredths: null,
      aboveUsual: false,
    });
    expect(r.medians.every((m) => m.employeesCompared === 0)).toBe(true);
    expect(JSON.stringify(r)).not.toContain('Lopez');
    expect((await report('2026-11-10')).rows).toEqual([]);
  });

  it('downloads the rows and the employees as CSV, with the formula guard', async () => {
    const rows = await get('/v1/reports/exceptions/rows.csv?from=2026-11-09&to=2026-11-09');
    expect(rows.statusCode).toBe(200);
    expect(rows.headers['content-type']).toContain('text/csv');
    expect(rows.headers['content-disposition']).toBe(
      'attachment; filename="exceptions-rows-2026-11-09-to-2026-11-09.csv"',
    );
    const lines = rows.body.split('\r\n');
    expect(lines[0]).toBe(
      'Kind,When,Business date,Order,Employee,Amount,Reason,Detail,Approved by',
    );
    expect(lines.slice(1, -1).map((l) => l.split(',').filter((_, i) => i !== 1))).toEqual([
      [
        'Changed after the kitchen got it',
        '2026-11-09',
        String(sent.displayNumber),
        'Manager',
        '8.49',
        '',
        'Quantity lowered',
        '',
      ],
      [
        'Changed after the kitchen got it',
        '2026-11-09',
        String(sent.displayNumber),
        'Manager',
        '8.49',
        '',
        'Line removed',
        '',
      ],
    ]);
    // A name that would start a formula gets the guard's apostrophe.
    await db
      .updateTable('employees')
      .set({ display_name: '=Manager' })
      .where('id', '=', staff.manager.employeeId)
      .execute();
    try {
      const employees = await get(
        '/v1/reports/exceptions/employees.csv?from=2026-11-09&to=2026-11-09',
      );
      expect(employees.statusCode).toBe(200);
      expect(employees.body.split('\r\n')).toEqual([
        'Employee,Orders,Kind,Events,Per 100 orders,Shop median per 100 orders,To review',
        "'=Manager,0,Changed after the kitchen got it,2,,,",
        '',
      ]);
    } finally {
      await db
        .updateTable('employees')
        .set({ display_name: 'Manager' })
        .where('id', '=', staff.manager.employeeId)
        .execute();
    }
    expect(
      (await get('/v1/reports/exceptions/rows.csv?from=2026-11-09&to=2026-11-09', 'cashier'))
        .statusCode,
    ).toBe(403);
    expect(
      (await get('/v1/reports/exceptions/other.csv?from=2026-11-09&to=2026-11-09')).statusCode,
    ).toBe(404);
  });

  it('is for managers and the owner only, over at most 366 days', async () => {
    expect(
      (await get('/v1/reports/exceptions?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect(
      (await get('/v1/reports/exceptions?from=2026-11-09&to=2026-11-09', 'owner')).statusCode,
    ).toBe(200);
    const after = await get('/v1/reports/exceptions?from=2026-11-10&to=2026-11-09');
    expect(after.statusCode).toBe(400);
    expect(after.json<{ error: { code: string } }>().error.code).toBe('REPORT_RANGE_INVALID');
    // 2025-11-09 to 2026-11-09 is 366 days: allowed; one more day is not.
    expect((await get('/v1/reports/exceptions?from=2025-11-09&to=2026-11-09')).statusCode).toBe(
      200,
    );
    const long = await get('/v1/reports/exceptions?from=2025-11-08&to=2026-11-09');
    expect(long.statusCode).toBe(400);
    expect(long.json<{ error: { code: string } }>().error.code).toBe('REPORT_RANGE_INVALID');
    expect((await get('/v1/reports/exceptions?from=2026-11-09')).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/reports/exceptions?from=2026-11-09&to=2026-11-09',
        })
      ).statusCode,
    ).toBe(401);
  });
});
