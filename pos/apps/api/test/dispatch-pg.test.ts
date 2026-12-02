import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { DispatchBoardSchema, DispatchRunDetailSchema } from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  StaffStore,
  CustomerStore,
  MenuStore,
  OrderStore,
  DriverShiftStore,
  DispatchQueries,
  DispatchStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';
import { readyDriver } from './helpers/ready-driver';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('dispatch authorization, privacy and command recovery', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, orders: OrderStore, menuId: string;
  let ownHeaders: Record<string, string>, otherHeaders: Record<string, string>;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    driver = systemIdGen.next(),
    coworker = systemIdGen.next(),
    shiftId = systemIdGen.next(),
    runId = systemIdGen.next(),
    customerId = systemIdGen.next();
  const selected = {
    customerId,
    customerVersion: 1,
    name: 'Synthetic delivery guest',
    flags: ['VIP' as const],
    phone: { id: systemIdGen.next(), label: 'Mobile', number: '+18315550122', primary: true },
    address: {
      id: systemIdGen.next(),
      label: 'Home',
      line1: '123 Synthetic Street',
      line2: '',
      city: 'Test',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
      instructions: 'Knock twice',
      primary: true,
    },
  };
  let ready: OrderSnapshot[] = [];
  const get = (path: string, headers = staff.manager.headers) =>
    app.inject({ method: 'GET', url: `/v1${path}`, headers });
  const command = (
    body: object,
    headers = staff.manager.headers,
    key: string = systemIdGen.next(),
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/dispatch/commands',
      headers: { ...headers, 'idempotency-key': key },
      payload: body,
    });
  const depart = () => ({
    type: 'DEPART',
    runId,
    shiftId,
    expectedShiftVersion: 1,
    stops: ready.map((s) => ({ orderId: s.id, expectedRevision: s.revision })),
  });
  it('preserves a closed-day rollback as a nonretryable conflict', async () => {
    const spy = vi
      .spyOn(DispatchStore.prototype, 'execute')
      .mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'PBD01' }));
    try {
      const response = await command(depart());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'BUSINESS_DAY_CLOSED', retryable: false },
      });
    } finally {
      spy.mockRestore();
    }
  });
  const actor = () => ({ deviceId: staff.deviceId, employeeId: staff.owner.employeeId });
  async function seedOrder(
    fulfillment: OrderSnapshot['fulfillment'] = { type: 'DELIVERY' },
    status: OrderSnapshot['fulfillmentStatus'] = 'READY',
  ) {
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment,
      fulfillmentStatus: status,
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.now().toISOString(),
      submittedAt: status === 'DRAFT' ? null : clock.now().toISOString(),
      createdBy: actor(),
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
      customer: selected,
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 0,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 0,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await orders.create({
      snapshot,
      events: [
        { type: 'OrderDrafted', channel: snapshot.channel, fulfillment, cart: snapshot.cart },
      ],
      actor: actor(),
      occurredAt: clock.now(),
    });
    return snapshot;
  }
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_dispatch'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'dispatch_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'dispatch_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const staffStore = new StaffStore(db);
    for (const [id, pin] of [
      [driver, '4567'],
      [coworker, '5678'],
    ] as const)
      await staffStore.createEmployee({
        id,
        locationId: location,
        displayName: 'Synthetic driver',
        roleId: 'DRIVER',
        pinHash: await hashPin(pin),
        now: clock.now(),
      });
    ownHeaders = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '4567', driver)).token,
      staff.deviceToken,
    );
    otherHeaders = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '5678', coworker)).token,
      staff.deviceToken,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    await new CustomerStore(db, clock, systemIdGen).save({
      locationId: location,
      id: customerId,
      expectedVersion: 0,
      key: 'customer',
      actor: actor(),
      details: {
        name: selected.name,
        notes: 'PRIVATE CRM NOTE',
        flags: selected.flags,
        phones: [selected.phone],
        addresses: [selected.address],
      },
    });
    orders = new OrderStore(db, clock, systemIdGen);
    ready = [await seedOrder(), await seedOrder()];
    await seedOrder({ type: 'PICKUP' });
    await seedOrder({ type: 'DELIVERY' }, 'DRAFT');
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2005 },
      { actor: actor(), key: 'shift', canManage: true },
    );
    // Q-82: a driver leaves only clocked in and with a bank.
    await readyDriver(db, { locationId: location, shiftId, employeeId: driver, clock });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires staff, dispatch management and current customer-view permission for the board', async () => {
    expect((await get('/dispatch/board', {})).statusCode).toBe(401);
    for (const headers of [ownHeaders, otherHeaders, staff.cashier.headers])
      expect((await get('/dispatch/board', headers)).statusCode).toBe(403);
    expect((await command(depart(), ownHeaders)).statusCode).toBe(403);
    expect((await command(depart(), staff.cashier.headers)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/dispatch/commands',
          headers: staff.manager.headers,
          payload: depart(),
        })
      ).statusCode,
    ).toBe(400);
    const boardResponse = await get('/dispatch/board');
    expect(boardResponse.body).not.toContain(selected.phone.id);
    expect(boardResponse.body).not.toContain(selected.address.id);
    expect(boardResponse.body).not.toContain('"primary"');
    const board = DispatchBoardSchema.parse(boardResponse.json());
    expect(board.readyOrders.map((o) => o.id).sort()).toEqual(ready.map((o) => o.id).sort());
    expect(board.runs).toEqual([]);
    expect(board.truncated).toEqual({ orders: false, runs: false });
    expect(board.readyOrders[0]?.customer).toMatchObject({
      name: selected.name,
      address: { instructions: 'Knock twice' },
    });
    expect(JSON.stringify(board)).not.toContain('PRIVATE CRM NOTE');
    expect(board.readyOrders[0]?.customer).not.toHaveProperty('customerId');
    expect(board.readyOrders[0]?.customer).not.toHaveProperty('flags');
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
      expect((await get('/dispatch/board')).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
  });
  it('departs once across HTTP-cache loss and exposes only the assigned driver’s active details', async () => {
    const first = await command(depart(), staff.manager.headers, 'depart');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ runId, version: 1 });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'depart').execute();
    expect((await command(depart(), staff.manager.headers, 'depart')).json()).toEqual(first.json());
    const own = await get(`/dispatch/runs/${runId}`, ownHeaders);
    expect(own.statusCode).toBe(200);
    expect(own.body).not.toContain(selected.phone.id);
    expect(own.body).not.toContain(selected.address.id);
    expect(own.body).not.toContain('"primary"');
    const detail = DispatchRunDetailSchema.parse(own.json());
    expect(detail.orders).toHaveLength(2);
    expect(detail.orders[0]?.customer?.phone?.number).toBe(selected.phone.number);
    const otherLocation = systemIdGen.next(),
      queries = new DispatchQueries(db, clock);
    expect(await queries.get(otherLocation, runId)).toBeUndefined();
    expect(await queries.mine(otherLocation, driver)).toBeUndefined();
    expect(await queries.board(otherLocation)).toMatchObject({ readyOrders: [], runs: [] });
    expect((await get(`/dispatch/runs/${runId}`, otherHeaders)).statusCode).toBe(404);
    // Automatic assignment is not configured here (no shop position): no plan, no line.
    expect((await get('/dispatch/mine', otherHeaders)).json()).toEqual({
      active: null,
      next: null,
      line: null,
    });
    expect((await get('/dispatch/mine', ownHeaders)).json()).toMatchObject({
      active: { run: { id: runId } },
      next: null,
      line: null,
    });
    const board = DispatchBoardSchema.parse((await get('/dispatch/board')).json());
    expect(board.readyOrders).toEqual([]);
    expect(board.runs).toHaveLength(1);
    expect(
      (
        await command(
          { ...depart(), stops: depart().stops.slice(0, 1) },
          staff.manager.headers,
          'depart',
        )
      ).statusCode,
    ).toBe(422);
  });
  it('rechecks manager authority before replay and blocks ordinary-order fulfillment bypass', async () => {
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('roles')
      .set({
        permissions: JSON.stringify(role.permissions.filter((p) => p !== 'DELIVERY_RUN_MANAGE')),
      })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      expect((await command(depart(), staff.manager.headers, 'depart')).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
    const bypass = await app.inject({
      method: 'POST',
      url: `/v1/orders/${ready[0]!.id}/fulfillment`,
      headers: { ...staff.manager.headers, 'idempotency-key': 'bypass' },
      payload: { action: 'DELIVERED', expectedRevision: 2 },
    });
    expect(bypass.statusCode, bypass.body).toBe(409);
    expect(bypass.json()).toMatchObject({ error: { code: 'ORDER_ASSIGNED_TO_RUN' } });
  });
  it('enforces ownership and versions, returns explicitly and removes driver access after return', async () => {
    expect(
      (await command({ type: 'RETURN', runId, expectedVersion: 1 }, ownHeaders)).statusCode,
    ).toBe(409);
    const deliver = {
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: ready[0]!.id,
      expectedRevision: 2,
    };
    expect((await command(deliver, otherHeaders)).statusCode).toBe(403);
    expect((await command({ ...deliver, expectedRevision: 9 }, ownHeaders)).statusCode).toBe(409);
    expect((await command(deliver, ownHeaders, 'deliver')).json()).toEqual({ runId, version: 2 });
    expect(
      (await command({ ...deliver, expectedVersion: 2, orderId: ready[1]!.id }, ownHeaders)).json(),
    ).toEqual({ runId, version: 3 });
    expect(
      (await command({ type: 'RETURN', runId, expectedVersion: 3 }, ownHeaders, 'return')).json(),
    ).toEqual({ runId, version: 4 });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'deliver').execute();
    expect((await command(deliver, ownHeaders, 'deliver')).json()).toEqual({ runId, version: 2 });
    expect((await get('/dispatch/mine', ownHeaders)).json()).toEqual({
      active: null,
      next: null,
      line: null,
    });
    expect((await get(`/dispatch/runs/${runId}`, ownHeaders)).statusCode).toBe(404);
    expect((await get(`/dispatch/runs/${runId}`)).statusCode).toBe(200);
    for (const order of ready)
      expect(await orders.get(order.id)).toMatchObject({
        paymentStatus: 'UNPAID',
        fulfillmentStatus: 'DELIVERED',
        quote: order.quote,
      });
  });
  it('reports truncation rather than silently dropping ready orders', async () => {
    for (let i = 0; i < 101; i++) await seedOrder();
    const board = DispatchBoardSchema.parse((await get('/dispatch/board')).json());
    expect(board.readyOrders).toHaveLength(100);
    expect(board.truncated.orders).toBe(true);
  });
  it('reports failures with ownership checks and requires current manager authority to resolve or replay', async () => {
    const s = await seedOrder(),
      failedRun = systemIdGen.next();
    expect(
      (
        await command({
          type: 'DEPART',
          runId: failedRun,
          shiftId,
          expectedShiftVersion: 1,
          stops: [{ orderId: s.id, expectedRevision: 1 }],
        })
      ).statusCode,
    ).toBe(200);
    const report = {
      type: 'REPORT_FAILURE',
      runId: failedRun,
      expectedVersion: 1,
      orderId: s.id,
      expectedRevision: 2,
      reason: 'No answer',
    };
    expect((await command(report, otherHeaders)).statusCode).toBe(403);
    expect((await command({ ...report, reason: ' ' }, ownHeaders)).statusCode).toBe(400);
    expect((await command({ ...report, expectedRevision: 9 }, ownHeaders)).statusCode).toBe(409);
    expect((await command(report, ownHeaders, 'report-failure')).json()).toEqual({
      runId: failedRun,
      version: 2,
    });
    expect((await command(report, ownHeaders, 'report-failure')).json()).toEqual({
      runId: failedRun,
      version: 2,
    });
    expect(
      (await command({ ...report, reason: 'Changed' }, ownHeaders, 'report-failure')).statusCode,
    ).toBe(422);
    const resolve = {
      ...report,
      type: 'RESOLVE_RETRY',
      expectedVersion: 2,
      expectedRevision: 3,
      reason: 'Customer reached; food ready',
      foodReady: true,
    };
    expect((await command(resolve, ownHeaders)).statusCode).toBe(403);
    expect((await command({ ...resolve, foodReady: false })).statusCode).toBe(400);
    expect(
      (await command({ type: 'RETURN', runId: failedRun, expectedVersion: 2 }, ownHeaders))
        .statusCode,
    ).toBe(409);
    const bypass = await app.inject({
      method: 'POST',
      url: `/v1/orders/${s.id}/fulfillment`,
      headers: { ...staff.manager.headers, 'idempotency-key': 'failure-bypass' },
      payload: { action: 'READY', expectedRevision: 3 },
    });
    expect(bypass.statusCode).toBe(409);
    expect((await command(resolve, staff.manager.headers, 'resolve-failure')).json()).toEqual({
      runId: failedRun,
      version: 3,
    });
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('roles')
      .set({
        permissions: JSON.stringify(role.permissions.filter((p) => p !== 'DELIVERY_RUN_MANAGE')),
      })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      expect((await command(resolve, staff.manager.headers, 'resolve-failure')).statusCode).toBe(
        403,
      );
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
    await db.deleteFrom('idempotency_keys').where('key', '=', 'resolve-failure').execute();
    expect((await command(resolve, staff.manager.headers, 'resolve-failure')).json()).toEqual({
      runId: failedRun,
      version: 3,
    });
    const detail = DispatchRunDetailSchema.parse(
      (await get(`/dispatch/runs/${failedRun}`, ownHeaders)).json(),
    );
    expect(detail.run.stops[0]).toMatchObject({
      failure: { reason: 'No answer' },
      resolution: { outcome: 'RETRY' },
    });
    expect(detail.orders[0]).toMatchObject({
      revision: 4,
      fulfillmentStatus: 'READY',
      customer: null,
      note: null,
      location: null,
    });
    expect(
      (await command({ type: 'RETURN', runId: failedRun, expectedVersion: 3 }, ownHeaders))
        .statusCode,
    ).toBe(200);
    expect((await get(`/dispatch/runs/${failedRun}`, ownHeaders)).statusCode).toBe(404);
    expect(await orders.get(s.id)).toMatchObject({
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      quote: s.quote,
    });
  });
});
