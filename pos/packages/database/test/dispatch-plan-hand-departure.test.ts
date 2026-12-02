import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchPlanStore } from '../src/delivery/dispatch-plans';
import { readyDriver } from './helpers/ready-driver';

/**
 * Backlog 19: the open-orders board can mark a delivery "Out for delivery" (or delivered)
 * outside a run; a shop day with no driver shifts needs that. When the order is on a planned
 * run, the same transaction takes it off the plan: the plan's version moves, the change is
 * recorded (ids only) and the board and phones are told. No planner run is involved here.
 */
const base = testDatabaseBaseUrl();
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const grid = (north: number, east: number) => ({
  latitude: north / KM_PER_DEGREE,
  longitude: east / KM_PER_DEGREE,
});

describe.skipIf(!base)('a delivery handed over by hand leaves its planned run (backlog 19)', () => {
  let db: Db;
  const clock = fakeClock('2026-11-14T19:00:00Z');
  const ids = systemIdGen;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_plan_hand'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function world() {
    clock.set('2026-11-14T19:00:00Z');
    const location = ids.next();
    const actor = { deviceId: ids.next(), employeeId: ids.next() };
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD',${JSON.stringify({ routeSuggestions: { shop: grid(0, 0) } })})`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, ids);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const orders = new OrderStore(db, clock, ids);
    const store = new DispatchPlanStore(db, clock, ids);
    const driver = async () => {
      const employeeId = ids.next(),
        shiftId = ids.next();
      await db
        .insertInto('employees')
        .values({
          id: employeeId,
          location_id: location,
          display_name: 'Synthetic driver',
          role_id: 'DRIVER',
          active: true,
          pin_hash: 'test-only',
          locked_until: null,
          failed_pin_attempts: 0,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      await new DriverShiftStore(db, clock, ids).execute(
        location,
        { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
        { actor, key: ids.next(), canManage: true },
      );
      // Q-82: only a driver clocked in and given a bank stands in line.
      await readyDriver(db, { locationId: location, shiftId, employeeId, clock, ids });
      clock.advanceMinutes(1);
      return { employeeId, shiftId };
    };
    const order = async (n: number, position: { latitude: number; longitude: number }) => {
      const at = clock.now().toISOString();
      const snapshot: OrderSnapshot = {
        id: ids.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY', note: 'Synthetic gate note' },
        fulfillmentStatus: 'READY',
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
        ],
        actor,
        occurredAt: clock.now(),
      });
      return snapshot;
    };
    /** The open-orders board's own move: no run, no planner. */
    const byHand = (s: OrderSnapshot, status: 'OUT_FOR_DELIVERY' | 'DELIVERED') =>
      orders.revise(s.id, s.revision, {
        snapshot: { ...s, fulfillmentStatus: status, revision: s.revision + 1 },
        events: [
          status === 'DELIVERED' ? { type: 'OrderDelivered' } : { type: 'OrderOutForDelivery' },
        ],
        actor,
        occurredAt: clock.now(),
      });
    const stops = async () =>
      (
        await db
          .selectFrom('delivery_plan_stops')
          .select('order_id')
          .where('location_id', '=', location)
          .orderBy('position')
          .execute()
      ).map((s) => s.order_id);
    const planRow = (shiftId: string) =>
      db
        .selectFrom('delivery_plans')
        .select(['version', 'locked'])
        .where('location_id', '=', location)
        .where('shift_id', '=', shiftId)
        .executeTakeFirstOrThrow();
    const told = async () =>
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
    const events = () =>
      db
        .selectFrom('delivery_plan_events')
        .selectAll()
        .where('location_id', '=', location)
        .orderBy('recorded_at')
        .orderBy('id')
        .execute();
    const board = async () => {
      const b = await store.board(location);
      if (b.status !== 'OK') throw new Error(`plan is ${b.status}`);
      return b;
    };
    return { location, actor, store, driver, order, byHand, stops, planRow, told, events, board };
  }

  it('out for delivery by hand: the stop goes, the version moves, the change is recorded and told', async () => {
    const w = await world();
    const d = await w.driver();
    const first = await w.order(1, grid(1, 0));
    const second = await w.order(2, grid(1, 0.3));
    await w.store.plan(w.location);
    expect(await w.stops()).toEqual([first.id, second.id]);
    const before = await w.planRow(d.shiftId);
    const toldBefore = await w.told();

    await w.byHand(first, 'OUT_FOR_DELIVERY');
    expect(await w.stops()).toEqual([second.id]);
    const after = await w.planRow(d.shiftId);
    expect(after.version).toBe(before.version + 1);
    expect(await w.told()).toBe(toldBefore + 1);
    const recorded = (await w.events()).at(-1);
    expect(recorded).toMatchObject({ event_type: 'PLANNED', order_id: first.id, device_id: null });
    expect(recorded?.detail).toEqual({
      changes: [
        {
          shiftId: d.shiftId,
          before: [first.id, second.id],
          after: [second.id],
          version: after.version,
        },
      ],
      releasedHolds: [],
      orderLeft: first.id,
    });
    // The board shows the run as it now is; a planner run afterwards has nothing to change.
    const run = (await w.board()).runs.find((r) => r.shiftId === d.shiftId);
    expect(run).toMatchObject({ version: after.version });
    expect(run?.stops.map((s) => s.order.id)).toEqual([second.id]);
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: false });
  });

  it('the last stop delivered by hand empties the plan and clears its lock', async () => {
    const w = await world();
    const d = await w.driver();
    const only = await w.order(1, grid(1, 0));
    await w.store.execute(
      w.location,
      { type: 'ASSIGN', orderId: only.id, shiftId: d.shiftId },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    expect(await w.planRow(d.shiftId)).toMatchObject({ locked: true });
    await w.byHand(only, 'DELIVERED');
    expect(await w.stops()).toEqual([]);
    expect(await w.planRow(d.shiftId)).toMatchObject({ locked: false });
    expect((await w.board()).runs).toEqual([]);
  });

  it('a held order marked out by hand loses its hold in the same write', async () => {
    const w = await world();
    const held = await w.order(1, grid(1, 0));
    await w.store.execute(
      w.location,
      { type: 'HOLD', orderId: held.id },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    await w.byHand(held, 'OUT_FOR_DELIVERY');
    expect(
      await db
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    expect((await w.events()).at(-1)?.detail).toEqual({
      changes: [],
      releasedHolds: [held.id],
      orderLeft: held.id,
    });
  });

  it('an order on no plan is marked out by hand and nothing about plans is written', async () => {
    const w = await world();
    const alone = await w.order(1, grid(1, 0));
    const toldBefore = await w.told();
    await w.byHand(alone, 'OUT_FOR_DELIVERY');
    expect(await w.events()).toEqual([]);
    expect(await w.told()).toBe(toldBefore);
  });

  it('a move refused on its revision leaves the plan as it was', async () => {
    const w = await world();
    const d = await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.store.plan(w.location);
    const before = await w.planRow(d.shiftId);
    await expect(w.byHand({ ...a, revision: 5 }, 'OUT_FOR_DELIVERY')).rejects.toThrow();
    expect(await w.stops()).toEqual([a.id]);
    expect(await w.planRow(d.shiftId)).toEqual(before);
  });
});
