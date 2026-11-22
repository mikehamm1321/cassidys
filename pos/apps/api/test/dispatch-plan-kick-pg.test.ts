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
 * Backlog 19 (quality review 2026-11-15): cancelling a planned delivery, changing it to
 * pickup, or marking it out for delivery by hand from the open-orders board changes the
 * delivery plan at once: no planner timer (none runs in these hubs) and no clock change.
 * The manual "Out for delivery" stays (a day with no driver shifts needs it); an order a
 * driver already left with still answers 409 ORDER_ASSIGNED_TO_RUN.
 */
const base = testDatabaseBaseUrl();
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const grid = (north: number, east: number) => ({
  latitude: north / KM_PER_DEGREE,
  longitude: east / KM_PER_DEGREE,
});
const ADDRESS = '77 Synthetic Lane';

describe.skipIf(!base)('order commands change the delivery plan at once (backlog 19)', () => {
  let db: Db;
  const apps: FastifyInstance[] = [];
  const clock = fakeClock('2026-11-14T19:00:00Z');
  let pin = 7000;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_plan_kick'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await db.destroy();
  });

  async function world() {
    const location = systemIdGen.next(),
      slug = `kick_${location.slice(-12).replaceAll('-', '')}`;
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug,
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ routeSuggestions: { shop: grid(0, 0) } }),
      })
      .execute();
    // No `dispatchPlanner.intervalMs`: this hub has no planner timer at all.
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: slug }),
      db,
      clock,
      outbox: { enabled: false },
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
      return { employeeId, shiftId, headers };
    };
    const order = async (
      n: number,
      position: { latitude: number; longitude: number },
      paymentStatus: OrderSnapshot['paymentStatus'] = 'UNPAID',
    ) => {
      const at = clock.now().toISOString();
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY', note: ADDRESS },
        fulfillmentStatus: 'READY',
        paymentStatus,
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
        ],
        actor,
        occurredAt: clock.now(),
      });
      return snapshot;
    };
    const get = (path: string, headers: Record<string, string> = staff.manager.headers) =>
      app.inject({ method: 'GET', url: `/v1${path}`, headers });
    const mine = async (headers: Record<string, string>) => {
      const response = await get('/dispatch/mine', headers);
      expect(response.statusCode, response.body).toBe(200);
      return DriverAssignmentSchema.parse(response.json());
    };
    const plan = async () => {
      const response = await get('/dispatch/plan');
      expect(response.statusCode, response.body).toBe(200);
      const body = DispatchPlanResponseSchema.parse(response.json());
      if (body.status !== 'OK') throw new Error(body.status);
      return body;
    };
    const post = (path: string, payload: object, headers = staff.owner.headers) =>
      app.inject({
        method: 'POST',
        url: `/v1${path}`,
        headers: { ...headers, 'idempotency-key': systemIdGen.next() },
        payload,
      });
    const replan = async () => {
      const response = await post(
        '/dispatch/plan-commands',
        { type: 'REPLAN' },
        staff.manager.headers,
      );
      expect(response.statusCode, response.body).toBe(200);
    };
    const storedStops = async () =>
      (
        await db
          .selectFrom('delivery_plan_stops')
          .select('order_id')
          .where('location_id', '=', location)
          .orderBy('position')
          .execute()
      ).map((s) => s.order_id);
    const planVersion = async (shiftId: string) =>
      (
        await db
          .selectFrom('delivery_plans')
          .select('version')
          .where('location_id', '=', location)
          .where('shift_id', '=', shiftId)
          .executeTakeFirst()
      )?.version;
    const dispatchChanged = async () =>
      Number(
        (
          await db
            .selectFrom('outbox_events')
            .select(({ fn }) => fn.countAll<string>().as('n'))
            .where('location_id', '=', location)
            .where('event_type', '=', 'dispatch.changed')
            .executeTakeFirstOrThrow()
        ).n,
      );
    return {
      app,
      location,
      staff,
      driver,
      order,
      mine,
      plan,
      post,
      replan,
      storedStops,
      planVersion,
      dispatchChanged,
    };
  }

  const stopsOf = async (w: Awaited<ReturnType<typeof world>>, headers: Record<string, string>) =>
    (await w.mine(headers)).next?.stops.map((s) => s.order.id) ?? [];

  it('a cancelled stop leaves the driver`s run at once and the run is planned again', async () => {
    const w = await world();
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    expect(await stopsOf(w, own.headers)).toEqual([a.id]);
    const version = await w.planVersion(own.shiftId);
    const told = await w.dispatchChanged();

    const cancelled = await w.post(`/orders/${a.id}/cancel`, {
      expectedRevision: 1,
      reason: 'Customer called to cancel',
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    // Straight after the answer: no timer ran and the clock did not move.
    expect(await stopsOf(w, own.headers)).toEqual([]);
    expect(await w.storedStops()).toEqual([]);
    expect(await w.planVersion(own.shiftId)).toBeGreaterThan(version ?? 0);
    // The board and the phones were told.
    expect(await w.dispatchChanged()).toBeGreaterThan(told);
  });

  it('cancelling one stop lets an order that was waiting take its place, at once', async () => {
    const w = await world();
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    // Placed after the last planner run: waiting until something plans again.
    const b = await w.order(2, grid(1, 0.1));
    expect(await stopsOf(w, own.headers)).toEqual([a.id]);
    const cancelled = await w.post(`/orders/${a.id}/cancel`, {
      expectedRevision: 1,
      reason: 'Customer called to cancel',
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(await stopsOf(w, own.headers)).toEqual([b.id]);
  });

  it('a delivery changed to pickup leaves the plan at once', async () => {
    const w = await world();
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    expect(await stopsOf(w, own.headers)).toEqual([a.id]);
    const changed = await w.post(`/orders/${a.id}/revise`, {
      expectedRevision: 1,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } }],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json<OrderSnapshot>().fulfillment.type).toBe('PICKUP');
    expect(await stopsOf(w, own.headers)).toEqual([]);
    expect(await w.storedStops()).toEqual([]);
  });

  it('"Out for delivery" by hand on a planned order takes it off the plan and the driver`s phone', async () => {
    const w = await world();
    const own = await w.driver();
    // Owner, 2026-11-22 (Q-83): only an order that owes nothing goes out by hand (this one is
    // $0, settled as comped), and only by someone with the dispatch right (the owner here).
    const a = await w.order(1, grid(1, 0), 'COMPED');
    await w.replan();
    expect(await stopsOf(w, own.headers)).toEqual([a.id]);
    const version = await w.planVersion(own.shiftId);
    const out = await w.post(`/orders/${a.id}/fulfillment`, {
      expectedRevision: 1,
      action: 'OUT_FOR_DELIVERY',
    });
    expect(out.statusCode, out.body).toBe(200);
    expect(out.json<OrderSnapshot>().fulfillmentStatus).toBe('OUT_FOR_DELIVERY');
    expect(await stopsOf(w, own.headers)).toEqual([]);
    expect(await w.storedStops()).toEqual([]);
    expect(await w.planVersion(own.shiftId)).toBeGreaterThan(version ?? 0);
    expect((await w.plan()).runs).toEqual([]);
    // Delivered by hand afterwards: nothing left to change.
    const delivered = await w.post(`/orders/${a.id}/fulfillment`, {
      expectedRevision: 2,
      action: 'DELIVERED',
    });
    expect(delivered.statusCode, delivered.body).toBe(200);
  });

  it('the manual path stays for a day with no driver shifts', async () => {
    const w = await world();
    // Q-83: paid (here $0, comped) and moved by the owner, who has the dispatch right.
    const a = await w.order(1, grid(1, 0), 'COMPED');
    const out = await w.post(`/orders/${a.id}/fulfillment`, {
      expectedRevision: 1,
      action: 'OUT_FOR_DELIVERY',
    });
    expect(out.statusCode, out.body).toBe(200);
  });

  it('an order a driver already left with still answers 409 ORDER_ASSIGNED_TO_RUN', async () => {
    const w = await world();
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const shift = await new DriverShiftStore(db, clock, systemIdGen).get(w.location, own.shiftId);
    const depart = await w.post(
      '/dispatch/commands',
      {
        type: 'DEPART',
        runId: systemIdGen.next(),
        shiftId: own.shiftId,
        expectedShiftVersion: shift?.version,
        stops: [{ orderId: a.id, expectedRevision: 1 }],
      },
      w.staff.manager.headers,
    );
    expect(depart.statusCode, depart.body).toBe(200);
    const current = (await new OrderStore(db, clock, systemIdGen).get(a.id))?.revision ?? 0;
    const delivered = await w.post(`/orders/${a.id}/fulfillment`, {
      expectedRevision: current,
      action: 'DELIVERED',
    });
    expect(delivered.statusCode).toBe(409);
    expect(delivered.json()).toMatchObject({ error: { code: 'ORDER_ASSIGNED_TO_RUN' } });
  });

  it('a planner failure after an order command leaves the command successful and logs no message text', async () => {
    const w = await world();
    const own = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.replan();
    const warn = vi.spyOn(w.app.log, 'warn');
    const planner = vi
      .spyOn(DispatchPlanStore.prototype, 'plan')
      .mockRejectedValueOnce(
        Object.assign(new Error(`SQL detail with ${ADDRESS}`), { code: 'XX000' }),
      );
    try {
      const cancelled = await w.post(`/orders/${a.id}/cancel`, {
        expectedRevision: 1,
        reason: 'Customer called to cancel',
      });
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(cancelled.json<OrderSnapshot>().fulfillmentStatus).toBe('CANCELLED');
      // The phone never shows a cancelled stop; the stored one goes with the next planner run.
      expect(await stopsOf(w, own.headers)).toEqual([]);
      expect(await w.storedStops()).toEqual([a.id]);
      await w.replan();
      expect(await w.storedStops()).toEqual([]);
      const logged = warn.mock.calls.filter((call) => call.includes('dispatch planner failed'));
      expect(logged).toHaveLength(1);
      expect(logged[0]?.[0]).toEqual({ errorName: 'Error', code: 'XX000' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain(ADDRESS);
    } finally {
      planner.mockRestore();
      warn.mockRestore();
    }
  });

  it('a pickup order command does not run the planner', async () => {
    const w = await world();
    const planner = vi.spyOn(DispatchPlanStore.prototype, 'plan');
    try {
      const created = await w.post(
        '/orders',
        {
          id: systemIdGen.next(),
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        },
        w.staff.cashier.headers,
      );
      expect(created.statusCode, created.body).toBe(201);
      const id = created.json<OrderSnapshot>().id;
      const cancelled = await w.post(`/orders/${id}/cancel`, {
        expectedRevision: 1,
        reason: 'Started by mistake',
      });
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(planner).not.toHaveBeenCalled();
    } finally {
      planner.mockRestore();
    }
  });
});
