import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DispatchPlanResponseSchema,
  DriverAssignmentSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  hashPin,
  StaffStore,
  MenuStore,
  OrderStore,
  DriverShiftStore,
  DispatchPlanStore,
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

/**
 * Automatic delivery assignment over HTTP (docs/specifications/AUTO_DISPATCH.md). Every test
 * has its own location and hub. Positions are on a km grid around a shop at 0,0:
 * (1 N, 0) is nearer than (1 N, 0.4 E), 0.4 km apart and the same way, so they ride together
 * with (1 N, 0) first. (1 S, 0) is the opposite way.
 */
const base = testDatabaseBaseUrl();
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const grid = (north: number, east: number) => ({
  latitude: north / KM_PER_DEGREE,
  longitude: east / KM_PER_DEGREE,
});
const ADDRESS = '77 Synthetic Lane';

describe.skipIf(!base)('automatic delivery assignment (API)', () => {
  let db: Db;
  const apps: FastifyInstance[] = [];
  const clock = fakeClock('2026-11-14T19:00:00Z');
  let pin = 6000;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_dispatch_plan'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await db.destroy();
  });

  async function world(
    settings: Record<string, unknown> = { routeSuggestions: { shop: grid(0, 0) } },
    deps: { dispatchPlanner?: { intervalMs?: number } } = {},
  ) {
    const location = systemIdGen.next(),
      slug = `plan_${location.slice(-12).replaceAll('-', '')}`;
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug,
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify(settings),
      })
      .execute();
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: slug }),
      db,
      clock,
      outbox: { enabled: false },
      ...deps,
    });
    apps.push(app);
    await app.ready();
    const staff: StaffFixture = await seedStaff(db, app, location, clock.now());
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const orders = new OrderStore(db, clock, systemIdGen);
    const actor = { deviceId: staff.deviceId, employeeId: staff.owner.employeeId };
    const driver = async () => {
      const employeeId = systemIdGen.next(),
        shiftId = systemIdGen.next(),
        code = String(++pin);
      await new StaffStore(db).createEmployee({
        id: employeeId,
        locationId: location,
        displayName: 'Synthetic driver',
        roleId: 'DRIVER',
        pinHash: await hashPin(code),
        now: clock.now(),
      });
      const headers = staffHeaders(
        (await loginWithPin(app, staff.deviceToken, code, employeeId)).token,
        staff.deviceToken,
      );
      await new DriverShiftStore(db, clock, systemIdGen).execute(
        location,
        { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
        { actor, key: systemIdGen.next(), canManage: true },
      );
      // Q-82: only a driver clocked in and given a bank stands in line.
      await readyDriver(db, { locationId: location, shiftId, employeeId, clock });
      // The first driver opened is back at the shop longest.
      clock.advanceSeconds(1);
      return { employeeId, shiftId, headers };
    };
    const order = async (
      n: number,
      position: { latitude: number; longitude: number },
      firedAgo?: number,
    ) => {
      const at = clock.now().toISOString();
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY', note: ADDRESS },
        fulfillmentStatus: firedAgo === undefined ? 'READY' : 'IN_PRODUCTION',
        paymentStatus: 'UNPAID',
        displayNumber: n,
        businessDate: '2026-11-14',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: at,
        submittedAt: at,
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
        customer: null,
        delivery: {
          menuVersionId: menuId,
          checkedAt: at,
          eligibility: { status: 'OUTSIDE' },
          notices: [],
          location: {
            status: 'MATCH',
            coordinates: position,
            precision: 'ROOFTOP',
            provider: 'synthetic',
            lookedUpAt: at,
            freshUntil: '2027-11-14T19:00:00.000Z',
            source: 'CACHE',
            stale: false,
          },
        },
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
          {
            type: 'OrderDrafted',
            channel: snapshot.channel,
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
          ...(firedAgo === undefined ? [] : [{ type: 'OrderFired' as const }]),
        ],
        actor,
        occurredAt: new Date(clock.now().getTime() - (firedAgo ?? 0) * 60_000),
      });
      return snapshot;
    };
    const get = (path: string, headers: Record<string, string> = staff.manager.headers) =>
      app.inject({ method: 'GET', url: `/v1${path}`, headers });
    const plan = async () => {
      const response = await get('/dispatch/plan');
      expect(response.statusCode, response.body).toBe(200);
      const body = DispatchPlanResponseSchema.parse(response.json());
      if (body.status !== 'OK') throw new Error(body.status);
      return body;
    };
    const mine = async (headers: Record<string, string>) => {
      const response = await get('/dispatch/mine', headers);
      expect(response.statusCode, response.body).toBe(200);
      return DriverAssignmentSchema.parse(response.json());
    };
    const send = (
      body: object,
      headers: Record<string, string> = staff.manager.headers,
      key: string = systemIdGen.next(),
    ) =>
      app.inject({
        method: 'POST',
        url: '/v1/dispatch/plan-commands',
        headers: { ...headers, 'idempotency-key': key },
        payload: body,
      });
    const replan = async () => {
      const response = await send({ type: 'REPLAN' });
      expect(response.statusCode, response.body).toBe(200);
    };
    return { app, location, staff, orders, driver, order, get, plan, mine, send, replan };
  }

  it('shows the plan to the board: one run for the driver back longest, nearer first, and the next driver in line', async () => {
    const w = await world();
    const first = await w.driver(),
      second = await w.driver();
    const far = await w.order(1, grid(1, 0.4));
    const near = await w.order(2, grid(1, 0));
    await w.replan();
    const body = await w.plan();
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({
      shiftId: first.shiftId,
      driverName: 'Synthetic driver',
      locked: false,
      waitMinutes: 0,
    });
    expect(body.runs[0]?.stops.map((s) => s.order.id)).toEqual([near.id, far.id]);
    expect(body.runs[0]?.stops[0]?.order.note).toBe(ADDRESS);
    expect(body.waiting).toEqual([]);
    expect(body.drivers.map((d) => [d.shiftId, d.state, d.lineNumber])).toEqual([
      [first.shiftId, 'AT_SHOP', 1],
      [second.shiftId, 'AT_SHOP', 2],
    ]);
    expect(body.runs.find((r) => r.shiftId === second.shiftId)).toBeUndefined();
  });

  it('gives a driver only their own plan; a cashier and anyone without board rights is refused', async () => {
    const w = await world();
    const own = await w.driver(),
      other = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    const mine = await w.mine(own.headers);
    expect(mine).toMatchObject({ active: null, next: { shiftId: own.shiftId }, line: null });
    expect(mine.next?.stops.map((s) => s.order.id)).toEqual([a.id]);
    const theirs = await w.get('/dispatch/mine', other.headers);
    expect(theirs.json()).toEqual({ active: null, next: null, line: { number: 2, of: 2 } });
    expect(theirs.body).not.toContain(a.id);
    expect(theirs.body).not.toContain(ADDRESS);
    expect((await w.get('/dispatch/mine', w.staff.cashier.headers)).statusCode).toBe(403);
    expect((await w.get('/dispatch/plan', {})).statusCode).toBe(401);
    for (const headers of [own.headers, other.headers, w.staff.cashier.headers]) {
      const denied = await w.get('/dispatch/plan', headers);
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain(a.id);
    }
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    for (const removed of ['CUSTOMER_VIEW', 'DELIVERY_RUN_MANAGE']) {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== removed)) })
        .where('id', '=', 'MANAGER')
        .execute();
      try {
        expect((await w.get('/dispatch/plan')).statusCode).toBe(403);
      } finally {
        await db
          .updateTable('roles')
          .set({ permissions: JSON.stringify(role.permissions) })
          .where('id', '=', 'MANAGER')
          .execute();
      }
    }
  });

  it('refuses every manager command from a driver, and START of another driver’s plan (403 each)', async () => {
    const w = await world();
    const own = await w.driver(),
      other = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    const version = (await w.plan()).runs[0]?.version ?? 0;
    for (const body of [
      { type: 'ASSIGN', orderId: a.id, shiftId: other.shiftId },
      { type: 'HOLD', orderId: a.id },
      { type: 'RELEASE', orderId: a.id },
      { type: 'REORDER', shiftId: own.shiftId, expectedVersion: version, orderIds: [a.id] },
      { type: 'LOCK', shiftId: own.shiftId, expectedVersion: version },
      { type: 'UNLOCK', shiftId: own.shiftId, expectedVersion: version },
      { type: 'REPLAN' },
    ]) {
      const response = await w.send(body, own.headers);
      expect(response.statusCode, body.type).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_FORBIDDEN' } });
    }
    const steal = await w.send(
      {
        type: 'START',
        shiftId: own.shiftId,
        expectedVersion: version,
        runId: systemIdGen.next(),
        foodInHand: false,
      },
      other.headers,
    );
    expect(steal.statusCode).toBe(403);
    expect(steal.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_FORBIDDEN' } });
    expect((await w.send({ type: 'REPLAN' }, w.staff.cashier.headers)).statusCode).toBe(403);
    // Nothing changed.
    expect((await w.plan()).runs[0]).toMatchObject({ shiftId: own.shiftId, version });
  });

  it('START by the driver departs the plan in order, once, and the phone shows the run', async () => {
    const w = await world();
    const own = await w.driver();
    const far = await w.order(1, grid(1, 0.4));
    const near = await w.order(2, grid(1, 0));
    await w.replan();
    const next = (await w.mine(own.headers)).next;
    const start = {
      type: 'START',
      shiftId: own.shiftId,
      expectedVersion: next?.version,
      runId: systemIdGen.next(),
      foodInHand: false,
    };
    const stale = await w.send(
      { ...start, expectedVersion: (next?.version ?? 0) + 1 },
      own.headers,
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: { code: 'DISPATCH_PLAN_CHANGED', message: 'Your run changed. Check it again.' },
    });
    const first = await w.send(start, own.headers, 'start-run');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ ok: true, runId: start.runId, runVersion: 1 });
    // The HTTP replay cache is lost: the hub's own record answers, and nothing leaves twice.
    await db.deleteFrom('idempotency_keys').where('key', '=', 'start-run').execute();
    expect((await w.send(start, own.headers, 'start-run')).json()).toEqual(first.json());
    expect(
      await db
        .selectFrom('delivery_runs')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([{ id: start.runId }]);
    const assignment = await w.mine(own.headers);
    expect(assignment.next).toBeNull();
    expect(assignment.line).toBeNull();
    expect(assignment.active?.run).toMatchObject({ id: start.runId, status: 'DEPARTED' });
    expect(assignment.active?.orders.map((o) => [o.id, o.fulfillmentStatus])).toEqual([
      [near.id, 'OUT_FOR_DELIVERY'],
      [far.id, 'OUT_FOR_DELIVERY'],
    ]);
    const body = await w.plan();
    expect(body.runs).toEqual([]);
    expect(body.drivers).toEqual([expect.objectContaining({ shiftId: own.shiftId, state: 'OUT' })]);
  });

  it('START refuses food not marked ready unless the driver confirms it is in the bag', async () => {
    const w = await world();
    const own = await w.driver();
    const cooking = await w.order(12, grid(1, 0), 20);
    await w.replan();
    const next = (await w.mine(own.headers)).next;
    expect(next?.stops.map((s) => s.ready)).toEqual([false]);
    const start = {
      type: 'START',
      shiftId: own.shiftId,
      expectedVersion: next?.version,
      runId: systemIdGen.next(),
      foodInHand: false,
    };
    const refused = await w.send(start, own.headers);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: {
        code: 'DISPATCH_PLAN_FOOD_NOT_READY',
        message: 'Order 12 is not marked ready. Confirm the food is in your bag.',
      },
    });
    expect(await w.orders.get(cooking.id)).toMatchObject({
      revision: 1,
      fulfillmentStatus: 'IN_PRODUCTION',
    });
    expect(
      await db
        .selectFrom('delivery_runs')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    const ok = await w.send({ ...start, foodInHand: true }, own.headers);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await w.orders.get(cooking.id)).toMatchObject({ fulfillmentStatus: 'OUT_FOR_DELIVERY' });
    expect((await w.orders.events(cooking.id)).map((e) => e.event.type)).toContain('OrderReady');
  });

  it('answers 409, never 403, when the driver’s own plan moved, emptied or never existed', async () => {
    const w = await world();
    const own = await w.driver(),
      other = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const start = (version: number) => ({
      type: 'START',
      shiftId: own.shiftId,
      expectedVersion: version,
      runId: systemIdGen.next(),
      foodInHand: false,
    });
    // Own shift, nothing planned yet.
    let response = await w.send(start(1), own.headers);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_CHANGED' } });
    await w.replan();
    const version = (await w.mine(own.headers)).next?.version ?? 0;
    // The manager moves the order to the other driver between the read and the press.
    expect(
      (await w.send({ type: 'ASSIGN', orderId: a.id, shiftId: other.shiftId })).statusCode,
    ).toBe(200);
    response = await w.send(start(version), own.headers);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: 'DISPATCH_PLAN_CHANGED', message: 'Your run changed. Check it again.' },
    });
    // A shift id nobody has.
    response = await w.send({ ...start(1), shiftId: systemIdGen.next() }, own.headers);
    expect(response.statusCode).toBe(409);
  });

  it('a manager reorders with the current version only, and can start a run for a driver', async () => {
    const w = await world();
    const own = await w.driver();
    const far = await w.order(1, grid(1, 0.4));
    const near = await w.order(2, grid(1, 0));
    await w.replan();
    const run = (await w.plan()).runs[0];
    const reorder = {
      type: 'REORDER',
      shiftId: own.shiftId,
      expectedVersion: (run?.version ?? 0) + 5,
      orderIds: [far.id, near.id],
    };
    const stale = await w.send(reorder);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_CHANGED' } });
    expect((await w.send({ ...reorder, expectedVersion: run?.version })).statusCode).toBe(200);
    const after = (await w.plan()).runs[0];
    expect(after?.stops.map((s) => s.order.id)).toEqual([far.id, near.id]);
    expect(after).toMatchObject({ locked: true, reason: 'set by a manager' });
    const started = await w.send({
      type: 'START',
      shiftId: own.shiftId,
      expectedVersion: after?.version,
      runId: systemIdGen.next(),
      foodInHand: false,
    });
    expect(started.statusCode, started.body).toBe(200);
    expect((await w.mine(own.headers)).active?.orders.map((o) => o.id)).toEqual([far.id, near.id]);
  });

  it('replans after a dispatch or shift command, and a planner failure never fails the command', async () => {
    const w = await world();
    const own = await w.driver(),
      other = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    expect((await w.plan()).runs.map((r) => r.shiftId)).toEqual([own.shiftId]);
    // The driver goes unavailable through the shift route: the order moves to the next driver.
    const shift = await new DriverShiftStore(db, clock, systemIdGen).get(w.location, own.shiftId);
    const away = await w.app.inject({
      method: 'POST',
      url: '/v1/driver-shifts/commands',
      headers: { ...w.staff.manager.headers, 'idempotency-key': systemIdGen.next() },
      payload: {
        type: 'AVAILABILITY',
        shiftId: own.shiftId,
        expectedVersion: shift?.version,
        availability: 'UNAVAILABLE',
      },
    });
    expect(away.statusCode, away.body).toBe(200);
    expect((await w.plan()).runs.map((r) => [r.shiftId, r.stops[0]?.order.id])).toEqual([
      [other.shiftId, a.id],
    ]);
    // A manual departure from the board always wins, and the plan follows it.
    const otherShift = await new DriverShiftStore(db, clock, systemIdGen).get(
      w.location,
      other.shiftId,
    );
    const spy = vi
      .spyOn(DispatchPlanStore.prototype, 'plan')
      .mockRejectedValueOnce(new Error('SQL detail with 1 Synthetic Street'));
    try {
      const depart = await w.app.inject({
        method: 'POST',
        url: '/v1/dispatch/commands',
        headers: { ...w.staff.manager.headers, 'idempotency-key': systemIdGen.next() },
        payload: {
          type: 'DEPART',
          runId: systemIdGen.next(),
          shiftId: other.shiftId,
          expectedShiftVersion: otherShift?.version,
          stops: [{ orderId: a.id, expectedRevision: 1 }],
        },
      });
      expect(depart.statusCode, depart.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    // The failed planner run left the stale plan; it is hidden, and the next run removes it.
    expect((await w.plan()).runs).toEqual([]);
    await w.replan();
    expect(
      await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
  });

  it('answers OFF or NOT_CONFIGURED and plans nothing', async () => {
    for (const [settings, status] of [
      [{ autoDispatch: { enabled: false }, routeSuggestions: { shop: grid(0, 0) } }, 'OFF'],
      [{}, 'NOT_CONFIGURED'],
    ] as const) {
      const w = await world(settings);
      const own = await w.driver();
      await w.order(1, grid(1, 0));
      expect((await w.get('/dispatch/plan')).json()).toEqual({ status });
      expect((await w.get('/dispatch/mine', own.headers)).json()).toEqual({
        active: null,
        next: null,
        line: null,
      });
      const replan = await w.send({ type: 'REPLAN' });
      expect(replan.statusCode).toBe(409);
      expect(replan.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_OFF' } });
      expect(
        await db
          .selectFrom('delivery_plans')
          .select('shift_id')
          .where('location_id', '=', w.location)
          .execute(),
      ).toEqual([]);
    }
  });

  it('plans on its timer when asked to', async () => {
    const w = await world(undefined, { dispatchPlanner: { intervalMs: 20 } });
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await vi.waitFor(
      async () => {
        expect((await w.mine(own.headers)).next?.stops.map((s) => s.order.id)).toEqual([a.id]);
      },
      { timeout: 5000, interval: 25 },
    );
  });

  it('a planner failure after a driver-shift command leaves the command successful and logs no message text', async () => {
    const w = await world();
    const own = await w.driver();
    const warn = vi.spyOn(w.app.log, 'warn');
    // Fails for this hub's location only (the timer test's hub keeps planning its own).
    const plan = vi
      .spyOn(DispatchPlanStore.prototype, 'plan')
      .mockImplementation((location: string) =>
        location === w.location
          ? Promise.reject(
              Object.assign(new Error(`SQL detail with ${ADDRESS}`), { code: 'XX000' }),
            )
          : Promise.resolve({ status: 'OK' as const, changed: false }),
      );
    try {
      const shift = await new DriverShiftStore(db, clock, systemIdGen).get(w.location, own.shiftId);
      const away = await w.app.inject({
        method: 'POST',
        url: '/v1/driver-shifts/commands',
        headers: { ...w.staff.manager.headers, 'idempotency-key': systemIdGen.next() },
        payload: {
          type: 'AVAILABILITY',
          shiftId: own.shiftId,
          expectedVersion: shift?.version,
          availability: 'UNAVAILABLE',
        },
      });
      expect(away.statusCode, away.body).toBe(200);
      expect(plan.mock.calls.filter(([location]) => location === w.location)).toHaveLength(1);
      expect(
        await new DriverShiftStore(db, clock, systemIdGen).get(w.location, own.shiftId),
      ).toMatchObject({ availability: 'UNAVAILABLE' });
      const logged = warn.mock.calls.filter((call) => call.includes('dispatch planner failed'));
      expect(logged).toHaveLength(1);
      expect(logged[0]?.[0]).toEqual({ errorName: 'Error', code: 'XX000' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(ADDRESS);
    } finally {
      plan.mockRestore();
      warn.mockRestore();
    }
  });

  it('answers a plain 503 for an unknown failure and logs only its name and code', async () => {
    const w = await world();
    const error = vi.spyOn(w.app.log, 'error');
    const board = vi
      .spyOn(DispatchPlanStore.prototype, 'board')
      .mockRejectedValueOnce(new Error(`SQL detail with ${ADDRESS}`));
    try {
      const response = await w.get('/dispatch/plan');
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain(ADDRESS);
      const logged = error.mock.calls.filter((call) =>
        call.includes('automatic assignment failed'),
      );
      expect(logged).toEqual([
        [{ errorName: 'Error', code: undefined }, 'automatic assignment failed'],
      ]);
      expect(JSON.stringify(error.mock.calls)).not.toContain(ADDRESS);
    } finally {
      board.mockRestore();
      error.mockRestore();
    }
  });

  it('a refusal because the run changed tidies the plan before the phone reloads', async () => {
    const w = await world();
    const own = await w.driver();
    await w.order(1, grid(1, 0));
    await w.replan();
    const spy = vi.spyOn(DispatchPlanStore.prototype, 'plan');
    try {
      const response = await w.send(
        {
          type: 'START',
          shiftId: own.shiftId,
          expectedVersion: 99,
          runId: systemIdGen.next(),
          foodInHand: false,
        },
        own.headers,
      );
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'DISPATCH_PLAN_CHANGED' } });
      // Only this hub's runs (the timer test's hub is still planning its own location).
      expect(spy.mock.calls.filter(([location]) => location === w.location)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});
