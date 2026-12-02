import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DriverCashViewSchema, type OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  StaffStore,
  DriverShiftStore,
  MenuStore,
  OrderStore,
  DispatchStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
  placeholderMenuInput,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';
import { readyDriver } from './helpers/ready-driver';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('cash HTTP authorization and durable recovery', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let own: Record<string, string>, other: Record<string, string>;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    driver = systemIdGen.next(),
    coworker = systemIdGen.next(),
    shiftId = systemIdGen.next(),
    drawerId = systemIdGen.next();
  const boot = async () => {
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'cash_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
  };
  const get = (path: string, headers = own) =>
    app.inject({ method: 'GET', url: `/v1/cash${path}`, headers });
  const command = (
    body: object,
    headers = staff.manager.headers,
    key: string = systemIdGen.next(),
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/cash/commands',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_cash'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'cash_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await boot();
    staff = await seedStaff(db, app, location, clock.now());
    const store = new StaffStore(db);
    for (const [id, pin] of [
      [driver, '4567'],
      [coworker, '5678'],
    ] as const)
      await store.createEmployee({
        id,
        locationId: location,
        displayName: 'Synthetic driver',
        roleId: 'DRIVER',
        pinHash: await hashPin(pin),
        now: clock.now(),
      });
    own = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '4567', driver)).token,
      staff.deviceToken,
    );
    other = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '5678', coworker)).token,
      staff.deviceToken,
    );
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2000 },
      { actor: { employeeId: driver, deviceId: staff.deviceId }, key: 'open', canManage: false },
    );
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires a paired signed-in cash role and idempotency key', async () => {
    expect((await get('/mine', {})).statusCode).toBe(401);
    expect((await get('/mine', staff.cashier.headers)).statusCode).toBe(403);
    expect((await get('/drawers')).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/cash/commands',
          headers: own,
          payload: { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 0, amountCents: 0 },
        })
      ).statusCode,
    ).toBe(400);
  });
  it('returns only the own shift to drivers and permits manager inspection without customer details', async () => {
    const result = await get('/mine');
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      cash: { shiftId, driverId: driver, status: 'UNSTARTED', version: 0 },
      orders: [],
      activeRun: false,
    });
    expect((await get('/mine', other)).json()).toBeNull();
    expect((await get(`/shifts/${shiftId}`, other)).statusCode).toBe(404);
    expect((await get(`/shifts/${shiftId}`, staff.manager.headers)).statusCode).toBe(200);
    expect((await get('/shifts/not-a-uuid')).statusCode).toBe(400);
    expect(result.body).not.toMatch(/phone|address|providerRef/);
  });
  // Note 6 (owner, 2026-11-25, D-6): the cash-out figures come from the hub; only a manager
  // records the cash-out, and a stale figure is refused without writing anything.
  it('shows the cash-out figures and lets only a manager record a cash-out', async () => {
    expect(DriverCashViewSchema.parse((await get('/mine')).json()).cashOut).toEqual({
      deliveriesTotalCents: 0,
      paidByCardCents: 0,
      handedInCents: 0,
      cashOwedCents: 0,
      bankCents: 2000,
    });
    const body = {
      type: 'CASH_OUT',
      shiftId,
      expectedVersion: 0,
      expectedOwedCents: 0,
      handedInCents: 0,
    };
    const refused = await command(body, own);
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('CASH_FORBIDDEN');
    const stale = await command({ ...body, expectedOwedCents: 100, handedInCents: 100 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('CASH_CONFLICT');
    expect(
      (await command({ ...body, handedInCents: 100 })).statusCode,
      'a different amount with no reason',
    ).toBe(400);
    expect(DriverCashViewSchema.parse((await get('/mine')).json()).cash.version).toBe(0);
  });
  it('records funded bank once and replays after hub restart and HTTP cache eviction', async () => {
    const create = { type: 'CREATE_DRAWER', drawerId, name: 'Front', openingCents: 10000 };
    expect((await command(create, own)).statusCode).toBe(403);
    expect((await command(create)).statusCode).toBe(200);
    const issue = {
      type: 'ISSUE_BANK',
      shiftId,
      expectedVersion: 0,
      drawerId,
      amountCents: 2000,
      reason: 'Actual bank issued',
    };
    const saved = await command(issue, staff.manager.headers, 'issue');
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ shiftId, version: 1 });
    await app.close();
    await boot();
    await db.deleteFrom('idempotency_keys').where('key', '=', 'issue').execute();
    expect((await command(issue, staff.manager.headers, 'issue')).json()).toEqual(saved.json());
    expect(
      (await command({ ...issue, amountCents: 2100 }, staff.manager.headers, 'issue')).statusCode,
    ).toBe(422);
    expect((await get('/drawers', staff.manager.headers)).json()).toEqual([
      { id: drawerId, name: 'Front', active: true, balanceCents: 8000 },
    ]);
    expect(
      DriverCashViewSchema.parse((await get('/mine')).json()).cash.projection.cashBalanceCents,
    ).toBe(2000);
  });
  it('rechecks manager authority before cached and durable receipt replay', async () => {
    const permissions = (
      await db
        .selectFrom('roles')
        .select('permissions')
        .where('id', '=', 'MANAGER')
        .executeTakeFirstOrThrow()
    ).permissions;
    await db
      .updateTable('roles')
      .set({ permissions: JSON.stringify(permissions.filter((p) => p !== 'CASH_MANAGE')) })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      const issue = {
        type: 'ISSUE_BANK',
        shiftId,
        expectedVersion: 0,
        drawerId,
        amountCents: 2000,
        reason: 'Actual bank issued',
      };
      expect((await command(issue, staff.manager.headers, 'issue')).statusCode).toBe(403);
      await db.deleteFrom('idempotency_keys').where('key', '=', 'issue').execute();
      expect((await command(issue, staff.manager.headers, 'issue')).statusCode).toBe(403);
      expect((await get(`/shifts/${shiftId}`, staff.manager.headers)).statusCode).toBe(404);
      expect((await get('/drawers', staff.manager.headers)).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
  });
  it('rejects fabricated card facts, fractional cash, unknown fields and other drivers declarations', async () => {
    for (const body of [
      { type: 'CARD_CAPTURED', amountCents: 100 },
      { type: 'CARD_TIP_EARNED', shiftId, amountCents: 100 },
      { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 1, amountCents: 1.5 },
      {
        type: 'DECLARE_CASH_TIPS',
        shiftId,
        expectedVersion: 1,
        amountCents: 1,
        cardNumber: 'not-allowed',
      },
    ])
      expect((await command(body, own)).statusCode).toBe(400);
    const body = { type: 'DECLARE_CASH_TIPS', shiftId, expectedVersion: 1, amountCents: 1200 };
    expect((await command(body, other)).statusCode).toBe(403);
    expect((await command(body, own)).statusCode).toBe(200);
    expect((await command(body, own)).statusCode).toBe(409);
  });
  it('records hand-in and explicit settlement, retaining the summary after clock out', async () => {
    expect(
      (
        await command({
          type: 'HAND_IN',
          shiftId,
          expectedVersion: 2,
          drawerId,
          amountCents: 2000,
          reason: 'Cash counted and received',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await command({
          type: 'SETTLE',
          shiftId,
          expectedVersion: 3,
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        })
      ).statusCode,
    ).toBe(200);
    const view = DriverCashViewSchema.parse((await get('/mine')).json());
    expect(view.cash).toMatchObject({
      status: 'SETTLED',
      version: 4,
      settlement: {
        bankIssuedCents: 2000,
        cashHandedInCents: 2000,
        declaredCashTipsCents: 1200,
        varianceCents: 0,
      },
    });
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'CLOSE', shiftId, expectedVersion: 1 },
      { actor: { employeeId: driver, deviceId: staff.deviceId }, key: 'close', canManage: false },
    );
    expect((await get('/mine')).json()).toBeNull();
    expect(
      DriverCashViewSchema.parse((await get(`/shifts/${shiftId}`)).json()).cash.settlement,
    ).toEqual(view.cash.settlement);
  });
  it('collects partial cash through HTTP and recovers original change after restart', async () => {
    const nextShift = systemIdGen.next(),
      orderId = systemIdGen.next(),
      runId = systemIdGen.next();
    const actor = { employeeId: staff.manager.employeeId, deviceId: staff.deviceId };
    const context = { actor, key: systemIdGen.next(), canManage: true };
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId: nextShift, employeeId: driver, bankCents: 0 },
      context,
    );
    // Q-82: a driver leaves only clocked in and with a bank: this shift's is $0.
    await readyDriver(db, { locationId: location, shiftId: nextShift, employeeId: driver, clock });
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuVersionId = (await menus.publish(location)).id;
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId,
      pricedAt: clock.nowIso(),
      submittedAt: clock.nowIso(),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      quote: {
        ok: true,
        menuVersionId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 1000,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 1000,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      actor,
      occurredAt: clock.now(),
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
    });
    await new DispatchStore(db, clock, systemIdGen).execute(
      location,
      {
        type: 'DEPART',
        runId,
        shiftId: nextShift,
        expectedShiftVersion: 1,
        stops: [{ orderId, expectedRevision: 1 }],
      },
      { ...context, key: systemIdGen.next() },
    );
    expect(DriverCashViewSchema.parse((await get('/mine')).json())).toMatchObject({
      activeRun: true,
      orders: [{ orderId, revision: 2, dueCents: 1000, collectible: true }],
    });
    const collect = {
      type: 'CAPTURE_CASH',
      shiftId: nextShift,
      expectedVersion: 1,
      orderId,
      expectedRevision: 2,
      amountCents: 500,
      tenderedCents: 1000,
    };
    expect((await command(collect, other)).statusCode).toBe(403);
    const saved = await command(collect, own, 'collect');
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      version: 2,
      orderRevision: 3,
      changeCents: 500,
      remainingCents: 500,
    });
    await app.close();
    await boot();
    await db.deleteFrom('idempotency_keys').where('key', '=', 'collect').execute();
    expect((await command(collect, own, 'collect')).json()).toEqual(saved.json());
    expect((await command(collect, own)).statusCode).toBe(409);
    expect(
      (
        await command(
          { ...collect, expectedVersion: 2, expectedRevision: 3, amountCents: 501 },
          own,
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await command(
          { ...collect, expectedVersion: 2, expectedRevision: 3, tenderedCents: 500 },
          own,
        )
      ).statusCode,
    ).toBe(200);
    expect(DriverCashViewSchema.parse((await get('/mine')).json())).toMatchObject({
      cash: { version: 3, projection: { cashBalanceCents: 1000 } },
      orders: [
        {
          orderId,
          revision: 4,
          capturedCents: 1000,
          dueCents: 0,
          collectible: false,
          paymentStatus: 'PAID',
        },
      ],
    });
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', orderId).execute(),
    ).toHaveLength(2);
  });
});
