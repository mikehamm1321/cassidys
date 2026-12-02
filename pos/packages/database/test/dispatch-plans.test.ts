import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import type { DispatchPlanResponse, OrderSnapshot } from '@cassidys/contracts';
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
import { DispatchStore } from '../src/delivery/dispatch';
import { DispatchPlanStore } from '../src/delivery/dispatch-plans';
import { readyDriver, settleDriverBank } from './helpers/ready-driver';

/**
 * Automatic delivery assignment on the hub (docs/specifications/AUTO_DISPATCH.md). Each test
 * has its own location. Positions are on a km grid around a shop at 0,0 (near the equator a
 * km of latitude or longitude is the same). Worked by hand:
 *   (1 N, 0) is 1.000 km out, (1 N, 0.4 E) is 1.077 km out and 0.4 km from it, same way;
 *   shop -> (1,0) -> (1,0.4) = 1.4 km beats shop -> (1,0.4) -> (1,0) = 1.477 km.
 *   (1 S, 0) is the opposite way from (1 N, 0).
 */
const base = testDatabaseBaseUrl();
const KM_PER_DEGREE = (6371008.8 * Math.PI) / 180 / 1000;
const grid = (north: number, east: number) => ({
  latitude: north / KM_PER_DEGREE,
  longitude: east / KM_PER_DEGREE,
});
const NOTE = 'Synthetic gate note 4321';
type Position = { latitude: number; longitude: number } | null;

describe.skipIf(!base)('automatic delivery assignment (hub store)', () => {
  let db: Db;
  const clock = fakeClock('2026-11-14T19:00:00Z');
  const ids = systemIdGen;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_plans'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function world(
    settings: Record<string, unknown> = { routeSuggestions: { shop: grid(0, 0) } },
  ) {
    clock.set('2026-11-14T19:00:00Z');
    const location = ids.next();
    const actor = { deviceId: ids.next(), employeeId: ids.next() };
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD',${JSON.stringify(settings)})`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, ids);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const orders = new OrderStore(db, clock, ids);
    const shifts = new DriverShiftStore(db, clock, ids);
    const store = new DispatchPlanStore(db, clock, ids);
    const asManager = { actor, canManage: true };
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
      await shifts.execute(
        location,
        { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
        { actor, key: ids.next(), canManage: true },
      );
      // Q-82: only a driver clocked in and given a bank stands in line.
      const { drawerId } = await readyDriver(db, {
        locationId: location,
        shiftId,
        employeeId,
        clock,
        ids,
      });
      // Each driver clocks in a minute after the one before: the first is back longest.
      clock.advanceMinutes(1);
      return { employeeId, shiftId, drawerId };
    };
    /** A confirmed delivery: READY, or IN_PRODUCTION fired `firedAgo` minutes ago. */
    const order = async (
      n: number,
      position: Position,
      options: { firedAgo?: number } = {},
    ): Promise<OrderSnapshot> => {
      const at = clock.now().toISOString();
      const cooking = options.firedAgo !== undefined;
      const snapshot: OrderSnapshot = {
        id: ids.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY', note: NOTE },
        fulfillmentStatus: cooking ? 'IN_PRODUCTION' : 'READY',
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
          location: position
            ? {
                status: 'MATCH',
                coordinates: position,
                precision: 'ROOFTOP',
                provider: 'synthetic',
                lookedUpAt: at,
                freshUntil: '2027-11-14T19:00:00.000Z',
                source: 'CACHE',
                stale: false,
              }
            : { status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' },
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
      // Store-layer fixture: the kitchen's fire time is the event's own time.
      await orders.create({
        snapshot,
        events: [
          {
            type: 'OrderDrafted',
            channel: snapshot.channel,
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
          ...(cooking ? [{ type: 'OrderFired' as const }] : []),
        ],
        actor,
        occurredAt: new Date(clock.now().getTime() - (options.firedAgo ?? 0) * 60_000),
      });
      return snapshot;
    };
    const board = async () => {
      const b = await store.board(location);
      if (b.status !== 'OK') throw new Error(`plan is ${b.status}`);
      return b;
    };
    const runOf = (b: Extract<DispatchPlanResponse, { status: 'OK' }>, shiftId: string) =>
      b.runs.find((r) => r.shiftId === shiftId);
    const stopIds = (b: Extract<DispatchPlanResponse, { status: 'OK' }>, shiftId: string) =>
      runOf(b, shiftId)?.stops.map((s) => s.order.id) ?? [];
    const events = () =>
      db
        .selectFrom('delivery_plan_events')
        .selectAll()
        .where('location_id', '=', location)
        .orderBy('recorded_at')
        .orderBy('id')
        .execute();
    const command = (raw: Parameters<DispatchPlanStore['execute']>[1], key: string = ids.next()) =>
      store.execute(location, raw, { ...asManager, key });
    return {
      location,
      actor,
      orders,
      shifts,
      store,
      driver,
      order,
      board,
      runOf,
      stopIds,
      events,
      command,
    };
  }

  it('gives two ready orders the same way to the driver back longest, nearer first', async () => {
    const w = await world();
    const first = await w.driver(),
      second = await w.driver();
    const far = await w.order(1, grid(1, 0.4));
    const near = await w.order(2, grid(1, 0));
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: true });
    const b = await w.board();
    expect(b.runs).toHaveLength(1);
    expect(b.runs[0]).toMatchObject({
      shiftId: first.shiftId,
      employeeId: first.employeeId,
      version: 1,
      locked: false,
      waitMinutes: 0,
      // The two stops are 0.4 km apart: 400 / 1609.344 = 0.2485 miles, said to one decimal
      // (the board speaks in miles since 2026-11-24; this line said "0.4 km apart").
      reason: 'same direction, 0.2 miles apart',
    });
    expect(w.stopIds(b, first.shiftId)).toEqual([near.id, far.id]);
    expect(b.runs[0]?.stops.map((s) => s.ready)).toEqual([true, true]);
    expect(b.waiting).toEqual([]);
    expect(b.drivers).toEqual([
      expect.objectContaining({ shiftId: first.shiftId, state: 'AT_SHOP', lineNumber: 1 }),
      expect.objectContaining({ shiftId: second.shiftId, state: 'AT_SHOP', lineNumber: 2 }),
    ]);
    // The driver sees it; the second driver has no plan, only a place in line.
    expect(await w.store.assignment(w.location, first.employeeId)).toMatchObject({
      next: { shiftId: first.shiftId },
      line: null,
    });
    expect(await w.store.assignment(w.location, second.employeeId)).toEqual({
      next: null,
      line: { number: 2, of: 2 },
    });
  });

  it('writes nothing when planning again finds nothing new', async () => {
    const w = await world();
    const d = await w.driver();
    await w.order(1, grid(1, 0));
    await w.order(2, grid(-1, 0));
    await w.store.plan(w.location);
    const outbox = () =>
      db
        .selectFrom('outbox_events')
        .select('id')
        .where('location_id', '=', w.location)
        .where('event_type', '=', 'dispatch.changed')
        .execute();
    const before = { events: await w.events(), outbox: await outbox(), board: await w.board() };
    expect(before.events.filter((e) => e.event_type === 'PLANNED')).toHaveLength(1);
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: false });
    clock.advanceSeconds(15);
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: false });
    expect(await w.events()).toEqual(before.events);
    expect(await outbox()).toEqual(before.outbox);
    const after = await w.board();
    expect(after.runs).toEqual(before.board.runs);
    expect(w.runOf(after, d.shiftId)?.version).toBe(1);
  });

  it('plans an address with no position alone, and with no drivers every order waits', async () => {
    const w = await world();
    const a = await w.order(1, grid(1, 0));
    const lost = await w.order(2, null);
    const b = await w.order(3, grid(1, 0.2));
    await w.store.plan(w.location);
    const empty = await w.board();
    expect(empty.runs).toEqual([]);
    expect(empty.waiting.map((o) => [o.order.id, o.reason])).toEqual([
      [a.id, 'NO_DRIVER'],
      [lost.id, 'NO_DRIVER'],
      [b.id, 'NO_DRIVER'],
    ]);
    const d1 = await w.driver(),
      d2 = await w.driver();
    await w.store.plan(w.location);
    const full = await w.board();
    expect(w.stopIds(full, d1.shiftId)).toEqual([a.id, b.id]);
    expect(w.stopIds(full, d2.shiftId)).toEqual([lost.id]);
    expect(w.runOf(full, d2.shiftId)?.reason).toBe('address not located, send alone');
    expect(full.waiting).toEqual([]);
  });

  it('treats food fired longer ago than kitchenMinutes as up, but not food fired a minute ago', async () => {
    const w = await world();
    await w.driver();
    const d2 = await w.driver();
    const done = await w.order(1, grid(1, 0), { firedAgo: 20 });
    const cooking = await w.order(2, grid(-1, 0), { firedAgo: 1 });
    await w.store.plan(w.location);
    const b = await w.board();
    expect(b.runs).toHaveLength(1);
    expect(b.runs[0]?.stops).toEqual([expect.objectContaining({ ready: false })]);
    expect(b.runs[0]?.stops[0]?.order.id).toBe(done.id);
    expect(b.runs[0]?.waitMinutes).toBe(0);
    // 14 minutes from up: it never holds a driver by itself.
    expect(b.waiting.map((o) => [o.order.id, o.ready, o.reason])).toEqual([
      [cooking.id, false, 'NOT_READY'],
    ]);
    expect(w.runOf(b, d2.shiftId)).toBeUndefined();
    // Once its kitchen time has passed it is planned for the next driver.
    clock.advanceMinutes(15);
    await w.store.plan(w.location);
    expect(w.stopIds(await w.board(), d2.shiftId)).toEqual([cooking.id]);
  });

  it('drops a cancelled, now-pickup or hand-departed order from its plan, and moves orders off a driver who left the line', async () => {
    const w = await world();
    const d1 = await w.driver(),
      d2 = await w.driver(),
      d3 = await w.driver(),
      d4 = await w.driver();
    // Four directions 3 km out (neighbours 4.2 km apart, over the 2 km limit), so each goes
    // alone: d1..d4 in order.
    const north = await w.order(1, grid(3, 0));
    const south = await w.order(2, grid(-3, 0));
    const east = await w.order(3, grid(0, 3));
    const west = await w.order(4, grid(0, -3));
    await w.store.plan(w.location);
    let b = await w.board();
    expect([d1, d2, d3, d4].map((d) => w.stopIds(b, d.shiftId))).toEqual([
      [north.id],
      [south.id],
      [east.id],
      [west.id],
    ]);
    const revise = (s: OrderSnapshot, change: Partial<OrderSnapshot>, events: never[]) =>
      w.orders.revise(s.id, s.revision, {
        snapshot: { ...s, ...change, revision: s.revision + 1 },
        events,
        actor: w.actor,
        occurredAt: clock.now(),
      });
    await revise(north, { fulfillmentStatus: 'CANCELLED' }, [
      { type: 'OrderCancelled', reason: 'Synthetic' } as never,
    ]);
    await revise(south, { fulfillment: { type: 'PICKUP' } }, [
      { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } } as never,
    ]);
    // A manager departs `east` by hand with d4: the board always wins.
    const shift4 = await w.shifts.get(w.location, d4.shiftId);
    await new DispatchStore(db, clock, ids).execute(
      w.location,
      {
        type: 'DEPART',
        runId: ids.next(),
        shiftId: d4.shiftId,
        expectedShiftVersion: shift4?.version ?? 0,
        stops: [{ orderId: east.id, expectedRevision: 1 }],
      },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    await w.store.plan(w.location);
    b = await w.board();
    // d4 is out; west, which was d4's, goes to the first driver in line.
    expect(b.runs.map((r) => [r.shiftId, r.stops.map((s) => s.order.id)])).toEqual([
      [d1.shiftId, [west.id]],
    ]);
    const plans = await db
      .selectFrom('delivery_plans')
      .select(['shift_id', 'version', 'locked'])
      .where('location_id', '=', w.location)
      .orderBy('version')
      .execute();
    expect(new Map(plans.map((p) => [p.shift_id, p.version]))).toEqual(
      new Map([
        [d1.shiftId, 2],
        [d2.shiftId, 2],
        [d3.shiftId, 2],
        [d4.shiftId, 2],
      ]),
    );
    expect(b.drivers.find((d) => d.shiftId === d4.shiftId)).toMatchObject({
      state: 'OUT',
      lineNumber: null,
    });
    // d1 goes unavailable: west moves to the next in line (d2).
    const shift1 = await w.shifts.get(w.location, d1.shiftId);
    await w.shifts.execute(
      w.location,
      {
        type: 'AVAILABILITY',
        shiftId: d1.shiftId,
        expectedVersion: shift1?.version ?? 0,
        availability: 'UNAVAILABLE',
      },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    await w.store.plan(w.location);
    b = await w.board();
    expect(b.runs.map((r) => [r.shiftId, r.stops.map((s) => s.order.id)])).toEqual([
      [d2.shiftId, [west.id]],
    ]);
    expect(b.drivers.find((d) => d.shiftId === d1.shiftId)).toMatchObject({
      state: 'UNAVAILABLE',
      lineNumber: null,
    });
    // d2 closes the shift: west moves on to d3.
    const shift2 = await w.shifts.get(w.location, d2.shiftId);
    // Q-82: d2 had a bank, so the shift closes after settlement.
    await settleDriverBank(db, {
      locationId: w.location,
      shiftId: d2.shiftId,
      clock,
      drawerId: d2.drawerId,
      ids,
    });
    await w.shifts.execute(
      w.location,
      { type: 'CLOSE', shiftId: d2.shiftId, expectedVersion: shift2?.version ?? 0 },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    await w.store.plan(w.location);
    b = await w.board();
    expect(b.runs.map((r) => [r.shiftId, r.stops.map((s) => s.order.id)])).toEqual([
      [d3.shiftId, [west.id]],
    ]);
    expect(b.drivers.map((d) => d.shiftId)).not.toContain(d2.shiftId);
    // d1 is back: the line counts from the switch back to available, so d1 is now last.
    const again = await w.shifts.get(w.location, d1.shiftId);
    clock.advanceMinutes(1);
    await w.shifts.execute(
      w.location,
      {
        type: 'AVAILABILITY',
        shiftId: d1.shiftId,
        expectedVersion: again?.version ?? 0,
        availability: 'AVAILABLE',
      },
      { actor: w.actor, key: ids.next(), canManage: true },
    );
    b = await w.board();
    expect(b.drivers.filter((d) => d.state === 'AT_SHOP').map((d) => d.shiftId)).toEqual([
      d3.shiftId,
      d1.shiftId,
    ]);
  });

  it('ASSIGN moves an order and locks the target; the planner then leaves it', async () => {
    const w = await world();
    const d1 = await w.driver(),
      d2 = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const b2 = await w.order(2, grid(1, 0.3));
    await w.store.plan(w.location);
    expect(w.stopIds(await w.board(), d1.shiftId)).toEqual([a.id, b2.id]);
    await w.command({ type: 'ASSIGN', orderId: b2.id, shiftId: d2.shiftId });
    let b = await w.board();
    expect(w.runOf(b, d1.shiftId)).toMatchObject({ locked: false, version: 2 });
    expect(w.stopIds(b, d1.shiftId)).toEqual([a.id]);
    expect(w.runOf(b, d2.shiftId)).toMatchObject({
      locked: true,
      version: 1,
      reason: 'set by a manager',
    });
    expect(w.stopIds(b, d2.shiftId)).toEqual([b2.id]);
    // The planner would have put it back with `a`; a manager's choice stays.
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: false });
    const c = await w.order(3, grid(1, 0.35));
    await w.store.plan(w.location);
    b = await w.board();
    // `c` lies with both; the locked run takes nothing, so it joins d1.
    expect(w.stopIds(b, d2.shiftId)).toEqual([b2.id]);
    expect(w.stopIds(b, d1.shiftId)).toEqual([a.id, c.id]);
    // Insert at a position; a fourth stop is refused.
    await w.command({ type: 'ASSIGN', orderId: c.id, shiftId: d2.shiftId, position: 1 });
    await w.command({ type: 'ASSIGN', orderId: a.id, shiftId: d2.shiftId, position: 2 });
    b = await w.board();
    expect(w.stopIds(b, d2.shiftId)).toEqual([c.id, a.id, b2.id]);
    expect(w.runOf(b, d1.shiftId)).toBeUndefined();
    const d = await w.order(4, grid(1, 0.1));
    await expect(
      w.command({ type: 'ASSIGN', orderId: d.id, shiftId: d2.shiftId }),
    ).rejects.toMatchObject({ kind: 'PLAN_FULL' });
    // Only drivers in line and eligible orders.
    await expect(
      w.command({ type: 'ASSIGN', orderId: d.id, shiftId: ids.next() }),
    ).rejects.toMatchObject({ kind: 'DRIVER_NOT_IN_LINE' });
    await expect(
      w.command({ type: 'ASSIGN', orderId: ids.next(), shiftId: d1.shiftId }),
    ).rejects.toMatchObject({ kind: 'ORDER_NOT_ELIGIBLE' });
  });

  it('HOLD keeps an order unassigned across runs, RELEASE gives it back, REORDER needs the current version, UNLOCK lets the planner add', async () => {
    const w = await world();
    const d1 = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const b2 = await w.order(2, grid(1, 0.3));
    await w.store.plan(w.location);
    await w.command({ type: 'HOLD', orderId: b2.id });
    for (let i = 0; i < 2; i++) {
      await w.store.plan(w.location);
      const b = await w.board();
      expect(w.stopIds(b, d1.shiftId)).toEqual([a.id]);
      expect(b.waiting.map((o) => [o.order.id, o.reason])).toEqual([[b2.id, 'HELD']]);
      // Not merely hidden on the board: the held order is on no stored plan.
      const stored = await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute();
      expect(stored.map((r) => r.order_id)).toEqual([a.id]);
    }
    await w.command({ type: 'RELEASE', orderId: b2.id });
    await w.store.plan(w.location);
    let b = await w.board();
    expect(w.stopIds(b, d1.shiftId)).toEqual([a.id, b2.id]);
    const version = w.runOf(b, d1.shiftId)?.version ?? 0;
    await expect(
      w.command({
        type: 'REORDER',
        shiftId: d1.shiftId,
        expectedVersion: version - 1,
        orderIds: [b2.id, a.id],
      }),
    ).rejects.toMatchObject({ kind: 'CHANGED' });
    await expect(
      w.command({
        type: 'REORDER',
        shiftId: d1.shiftId,
        expectedVersion: version,
        orderIds: [a.id],
      }),
    ).rejects.toMatchObject({ kind: 'CHANGED' });
    await w.command({
      type: 'REORDER',
      shiftId: d1.shiftId,
      expectedVersion: version,
      orderIds: [b2.id, a.id],
    });
    await w.store.plan(w.location);
    b = await w.board();
    expect(w.stopIds(b, d1.shiftId)).toEqual([b2.id, a.id]);
    expect(w.runOf(b, d1.shiftId)).toMatchObject({ locked: true, version: version + 1 });
    // Locked: a new order the same way is not added.
    const c = await w.order(3, grid(1, 0.1));
    await w.store.plan(w.location);
    b = await w.board();
    expect(w.stopIds(b, d1.shiftId)).toEqual([b2.id, a.id]);
    await expect(
      w.command({ type: 'UNLOCK', shiftId: d1.shiftId, expectedVersion: version }),
    ).rejects.toMatchObject({ kind: 'CHANGED' });
    await w.command({ type: 'UNLOCK', shiftId: d1.shiftId, expectedVersion: version + 1 });
    await w.store.plan(w.location);
    b = await w.board();
    expect(w.runOf(b, d1.shiftId)).toMatchObject({ locked: false });
    expect(new Set(w.stopIds(b, d1.shiftId))).toEqual(new Set([a.id, b2.id, c.id]));
    // LOCK at the current version; a replay answers the same and changes nothing.
    const current = w.runOf(b, d1.shiftId)?.version ?? 0;
    const key = ids.next();
    await w.command({ type: 'LOCK', shiftId: d1.shiftId, expectedVersion: current }, key);
    await w.command({ type: 'LOCK', shiftId: d1.shiftId, expectedVersion: current }, key);
    expect(w.runOf(await w.board(), d1.shiftId)).toMatchObject({
      locked: true,
      version: current + 1,
    });
    await expect(
      w.command({ type: 'UNLOCK', shiftId: d1.shiftId, expectedVersion: current + 1 }, key),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });

  it('a held order that leaves loses its hold', async () => {
    const w = await world();
    const a = await w.order(1, grid(1, 0));
    await w.command({ type: 'HOLD', orderId: a.id });
    await w.orders.revise(a.id, 1, {
      snapshot: { ...a, fulfillmentStatus: 'CANCELLED', revision: 2 },
      events: [{ type: 'OrderCancelled', reason: 'Synthetic' }],
      actor: w.actor,
      occurredAt: clock.now(),
    });
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: true });
    expect(
      await db
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    const planned = (await w.events()).find((e) => e.event_type === 'PLANNED');
    expect(planned?.detail).toEqual({ changes: [], releasedHolds: [a.id] });
  });

  it('does nothing when turned off or when the shop position is unknown', async () => {
    for (const [settings, status] of [
      [{ autoDispatch: { enabled: false }, routeSuggestions: { shop: grid(0, 0) } }, 'OFF'],
      [{}, 'NOT_CONFIGURED'],
      [
        { autoDispatch: { kitchenMinutes: 0 }, routeSuggestions: { shop: grid(0, 0) } },
        'NOT_CONFIGURED',
      ],
    ] as const) {
      const w = await world(settings);
      const d = await w.driver();
      await w.order(1, grid(1, 0));
      expect(await w.store.plan(w.location)).toEqual({ status, changed: false });
      expect(await w.store.board(w.location)).toEqual({ status });
      expect(await w.store.assignment(w.location, d.employeeId)).toEqual({
        next: null,
        line: null,
      });
      expect(
        await db
          .selectFrom('delivery_plans')
          .select('shift_id')
          .where('location_id', '=', w.location)
          .execute(),
      ).toEqual([]);
      await expect(w.command({ type: 'REPLAN' })).rejects.toMatchObject({ kind: 'OFF' });
    }
    // The shop can come from the delivery circle when the settings have none.
    const w = await world({});
    const d = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const fromZones = new DispatchPlanStore(db, clock, ids, {
      shopFallback: () => Promise.resolve(grid(0, 0)),
    });
    expect(await fromZones.plan(w.location)).toEqual({ status: 'OK', changed: true });
    expect(await fromZones.assignment(w.location, d.employeeId)).toMatchObject({
      next: { stops: [{ order: { id: a.id } }] },
    });
  });

  it('START marks confirmed food ready and departs in plan order, once', async () => {
    const w = await world();
    const d = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const cooking = await w.order(2, grid(1, 0.3), { firedAgo: 20 });
    await w.store.plan(w.location);
    const run = w.runOf(await w.board(), d.shiftId);
    expect(run?.stops.map((s) => [s.order.id, s.ready])).toEqual([
      [a.id, true],
      [cooking.id, false],
    ]);
    const self = {
      actor: { deviceId: w.actor.deviceId, employeeId: d.employeeId },
      canManage: false,
    };
    const start = {
      type: 'START' as const,
      shiftId: d.shiftId,
      expectedVersion: run?.version ?? 0,
      runId: ids.next(),
      foodInHand: false,
    };
    await expect(
      w.store.execute(w.location, start, { ...self, key: 'no-food' }),
    ).rejects.toMatchObject({
      kind: 'FOOD_NOT_READY',
      message: 'Order 2 is not marked ready. Confirm the food is in your bag.',
    });
    expect(await w.orders.get(cooking.id)).toMatchObject({
      revision: 1,
      fulfillmentStatus: 'IN_PRODUCTION',
    });
    const go = { ...start, foodInHand: true };
    const saved = await w.store.execute(w.location, go, { ...self, key: 'go' });
    expect(saved).toEqual({ ok: true, runId: go.runId, runVersion: 1 });
    expect(await w.store.execute(w.location, go, { ...self, key: 'go' })).toEqual(saved);
    const stops = await db
      .selectFrom('delivery_run_stops')
      .select(['order_id', 'position'])
      .where('location_id', '=', w.location)
      .orderBy('position')
      .execute();
    expect(stops).toEqual([
      { order_id: a.id, position: 1 },
      { order_id: cooking.id, position: 2 },
    ]);
    expect(await w.orders.get(cooking.id)).toMatchObject({ fulfillmentStatus: 'OUT_FOR_DELIVERY' });
    expect((await w.orders.events(cooking.id)).map((e) => e.event.type)).toEqual([
      'OrderDrafted',
      'OrderFired',
      'OrderReady',
      'OrderOutForDelivery',
    ]);
    expect(
      await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    expect(await w.store.assignment(w.location, d.employeeId)).toEqual({ next: null, line: null });
    // The planner after a start changes nothing more.
    expect(await w.store.plan(w.location)).toEqual({ status: 'OK', changed: false });
  });

  it('START resumes a departure whose answer was lost, and never leaves twice', async () => {
    const w = await world();
    const d = await w.driver();
    await w.order(1, grid(1, 0));
    await w.store.plan(w.location);
    const run = w.runOf(await w.board(), d.shiftId);
    const go = {
      type: 'START' as const,
      shiftId: d.shiftId,
      expectedVersion: run?.version ?? 0,
      runId: ids.next(),
      foodInHand: false,
    };
    const ctx = {
      actor: { deviceId: w.actor.deviceId, employeeId: d.employeeId },
      canManage: false,
      key: 'lost',
    };
    // Simulate a crash after the departure and before the plan was cleared: fail step 3 once.
    const original = DispatchPlanStore.prototype['record' as never] as (
      ...args: unknown[]
    ) => Promise<void>;
    let fail = true;
    (DispatchPlanStore.prototype as unknown as Record<string, unknown>)['record'] = function (
      this: unknown,
      ...args: unknown[]
    ) {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('connection lost'));
      }
      return original.apply(this, args);
    };
    try {
      await expect(w.store.execute(w.location, go, ctx)).rejects.toThrow('connection lost');
    } finally {
      (DispatchPlanStore.prototype as unknown as Record<string, unknown>)['record'] = original;
    }
    expect(await w.store.execute(w.location, go, ctx)).toEqual({
      ok: true,
      runId: go.runId,
      runVersion: 1,
    });
    expect(
      await db
        .selectFrom('delivery_runs')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([{ id: go.runId }]);
  });

  it('writes nothing but ids in delivery_plan_events', async () => {
    const w = await world();
    const d1 = await w.driver(),
      d2 = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const b2 = await w.order(2, grid(-1, 0));
    await w.store.plan(w.location);
    await w.command({ type: 'ASSIGN', orderId: b2.id, shiftId: d1.shiftId, position: 1 }, 'assign');
    await w.command({ type: 'HOLD', orderId: a.id });
    const rows = await w.events();
    // The store alone does not replan after a command (the API does).
    expect(rows.map((r) => r.event_type)).toEqual(['PLANNED', 'ASSIGN', 'HOLD']);
    const assign = rows.find((r) => r.event_type === 'ASSIGN');
    expect(assign).toMatchObject({
      shift_id: d1.shiftId,
      order_id: b2.id,
      command_key: 'assign',
      employee_id: w.actor.employeeId,
    });
    expect(assign?.detail).toEqual({
      orderId: b2.id,
      shiftId: d1.shiftId,
      fromShiftId: d2.shiftId,
      position: 1,
      version: 2,
      answer: { ok: true },
    });
    const text = JSON.stringify(rows);
    for (const secret of [NOTE, 'Synthetic driver', 'latitude', 'synthetic', 'ROOFTOP'])
      expect(text).not.toContain(secret);
  });

  /** Two orders the same way on one driver's plan; then the first is cancelled. */
  async function oneLeft() {
    const w = await world();
    const d = await w.driver();
    const gone = await w.order(1, grid(1, 0));
    const kept = await w.order(2, grid(1, 0.3));
    await w.store.plan(w.location);
    const run = w.runOf(await w.board(), d.shiftId);
    expect(run?.stops.map((s) => s.order.id)).toEqual([gone.id, kept.id]);
    await w.orders.revise(gone.id, 1, {
      snapshot: { ...gone, fulfillmentStatus: 'CANCELLED', revision: 2 },
      events: [{ type: 'OrderCancelled', reason: 'Synthetic' }],
      actor: w.actor,
      occurredAt: clock.now(),
    });
    // No planner run: the stored plan still lists the cancelled order at the same version.
    const shown = w.runOf(await w.board(), d.shiftId);
    expect(shown?.version).toBe(run?.version);
    expect(shown?.stops.map((s) => s.order.id)).toEqual([kept.id]);
    return { w, d, kept, version: run?.version ?? 0 };
  }

  it('START leaves with the stops the phone showed when one order left, with no planner run in between', async () => {
    const { w, d, kept, version } = await oneLeft();
    const go = {
      type: 'START' as const,
      shiftId: d.shiftId,
      expectedVersion: version,
      runId: ids.next(),
      foodInHand: false,
    };
    expect(
      await w.store.execute(w.location, go, {
        actor: { deviceId: w.actor.deviceId, employeeId: d.employeeId },
        canManage: false,
        key: 'start-after-cancel',
      }),
    ).toEqual({ ok: true, runId: go.runId, runVersion: 1 });
    expect(
      await db
        .selectFrom('delivery_run_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([{ order_id: kept.id }]);
    expect(
      await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
  });

  it('REORDER judges the run the board showed when one order left, with no planner run in between', async () => {
    const { w, d, kept, version } = await oneLeft();
    await w.command({
      type: 'REORDER',
      shiftId: d.shiftId,
      expectedVersion: version,
      orderIds: [kept.id],
    });
    const run = w.runOf(await w.board(), d.shiftId);
    expect(run).toMatchObject({ locked: true, version: version + 1 });
    expect(run?.stops.map((s) => s.order.id)).toEqual([kept.id]);
    // The cancelled order's stored stop is gone with the save.
    expect(
      await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([{ order_id: kept.id }]);
  });

  it('switching off clears every plan, lock and hold once, and a second run while off writes nothing', async () => {
    const w = await world();
    const d1 = await w.driver(),
      d2 = await w.driver();
    await w.order(1, grid(1, 0));
    const b2 = await w.order(2, grid(-1, 0));
    const held = await w.order(3, grid(0, 3));
    await w.store.plan(w.location);
    const before = await w.board();
    await w.command({
      type: 'LOCK',
      shiftId: d2.shiftId,
      expectedVersion: w.runOf(before, d2.shiftId)?.version ?? 0,
    });
    await w.command({ type: 'HOLD', orderId: held.id });
    expect(w.stopIds(await w.board(), d2.shiftId)).toEqual([b2.id]);
    const versions = async () =>
      new Map(
        (
          await db
            .selectFrom('delivery_plans')
            .select(['shift_id', 'version', 'locked'])
            .where('location_id', '=', w.location)
            .execute()
        ).map((p) => [p.shift_id, [p.version, p.locked]]),
      );
    const was = await versions();
    const planned = async () => (await w.events()).filter((e) => e.event_type === 'PLANNED').length;
    const published = async () =>
      (
        await db
          .selectFrom('outbox_events')
          .select('id')
          .where('location_id', '=', w.location)
          .execute()
      ).length;
    const counts = { planned: await planned(), published: await published() };
    for (const settings of [
      { autoDispatch: { enabled: false }, routeSuggestions: { shop: grid(0, 0) } },
      {},
    ]) {
      await db
        .updateTable('locations')
        .set({ settings: JSON.stringify(settings) })
        .where('id', '=', w.location)
        .execute();
      expect((await w.store.plan(w.location)).status).not.toBe('OK');
    }
    // Both settings were planned once each; only the first run had anything to clear.
    expect(await planned()).toBe(counts.planned + 1);
    expect(await published()).toBe(counts.published + 1);
    expect(await versions()).toEqual(
      new Map([
        [d1.shiftId, [(was.get(d1.shiftId)?.[0] as number) + 1, false]],
        [d2.shiftId, [(was.get(d2.shiftId)?.[0] as number) + 1, false]],
      ]),
    );
    expect(
      await db
        .selectFrom('delivery_plan_stops')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    expect(await w.store.plan(w.location)).toEqual({ status: 'NOT_CONFIGURED', changed: false });
    expect(await planned()).toBe(counts.planned + 1);
    // On again: planned afresh, nothing locked or held from before.
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ routeSuggestions: { shop: grid(0, 0) } }) })
      .where('id', '=', w.location)
      .execute();
    await w.store.plan(w.location);
    const after = await w.board();
    expect(after.runs.every((r) => !r.locked)).toBe(true);
    expect(after.waiting.filter((o) => o.reason === 'HELD')).toEqual([]);
  });

  it('START after a crash between marking food ready and the departure departs once on retry', async () => {
    const w = await world();
    const d = await w.driver();
    const cooking = await w.order(1, grid(1, 0), { firedAgo: 20 });
    await w.store.plan(w.location);
    const go = {
      type: 'START' as const,
      shiftId: d.shiftId,
      expectedVersion: w.runOf(await w.board(), d.shiftId)?.version ?? 0,
      runId: ids.next(),
      foodInHand: true,
    };
    const ctx = {
      actor: { deviceId: w.actor.deviceId, employeeId: d.employeeId },
      canManage: false,
      key: 'crash-before-depart',
    };
    const spy = vi
      .spyOn(DispatchStore.prototype, 'execute')
      .mockRejectedValueOnce(new Error('connection lost'));
    try {
      await expect(w.store.execute(w.location, go, ctx)).rejects.toThrow('connection lost');
    } finally {
      spy.mockRestore();
    }
    // The food was confirmed in hand: it stays marked ready, and nothing left yet.
    expect(await w.orders.get(cooking.id)).toMatchObject({ fulfillmentStatus: 'READY' });
    expect(
      await db
        .selectFrom('delivery_runs')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
    expect(await w.store.execute(w.location, go, ctx)).toEqual({
      ok: true,
      runId: go.runId,
      runVersion: 1,
    });
    expect(await w.store.execute(w.location, go, ctx)).toEqual({
      ok: true,
      runId: go.runId,
      runVersion: 1,
    });
    expect(
      await db
        .selectFrom('delivery_runs')
        .select('id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([{ id: go.runId }]);
    expect(
      (await w.orders.events(cooking.id)).filter((e) => e.event.type === 'OrderReady'),
    ).toHaveLength(1);
  });

  it('START refuses a run with a held stop and writes nothing', async () => {
    const w = await world();
    const d = await w.driver();
    const a = await w.order(1, grid(1, 0));
    const b2 = await w.order(2, grid(1, 0.3), { firedAgo: 20 });
    await w.store.plan(w.location);
    const version = w.runOf(await w.board(), d.shiftId)?.version ?? 0;
    const ctx = {
      actor: { deviceId: w.actor.deviceId, employeeId: d.employeeId },
      canManage: false,
    };
    const go = {
      type: 'START' as const,
      shiftId: d.shiftId,
      expectedVersion: version,
      runId: ids.next(),
      foodInHand: true,
    };
    // A hold landing on the stored plan without moving its version (a race with the planner).
    await db
      .insertInto('delivery_plan_holds')
      .values({
        location_id: w.location,
        order_id: b2.id,
        held_by: w.actor.employeeId,
        held_at: clock.now(),
      })
      .execute();
    const nothingWritten = async () => {
      expect(
        await db
          .selectFrom('delivery_runs')
          .select('id')
          .where('location_id', '=', w.location)
          .execute(),
      ).toEqual([]);
      expect(await w.orders.get(b2.id)).toMatchObject({
        revision: 1,
        fulfillmentStatus: 'IN_PRODUCTION',
      });
      expect(await w.orders.get(a.id)).toMatchObject({ revision: 1 });
      expect((await w.events()).filter((e) => e.event_type === 'START')).toEqual([]);
    };
    await expect(w.store.execute(w.location, go, { ...ctx, key: 'held-1' })).rejects.toMatchObject({
      kind: 'CHANGED',
    });
    await nothingWritten();
    // The ordinary way: a manager's HOLD moves the version, so the phone's press is refused too.
    await db.deleteFrom('delivery_plan_holds').where('location_id', '=', w.location).execute();
    await w.command({ type: 'HOLD', orderId: b2.id });
    await expect(w.store.execute(w.location, go, { ...ctx, key: 'held-2' })).rejects.toMatchObject({
      kind: 'CHANGED',
    });
    await nothingWritten();
  });

  /** Hold the shop's row lock in another transaction until `release` is called. */
  async function holdShopLock(location: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const done = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', location)
        .forNoKeyUpdate()
        .execute();
      locked();
      await released;
    });
    await isLocked;
    return {
      release: async () => {
        release();
        await done;
      },
    };
  }
  const settlesWithin = async <T>(work: Promise<T>, ms: number) =>
    Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);

  it('switched off with nothing to clear, the planner does not wait for the shop lock', async () => {
    const w = await world({
      autoDispatch: { enabled: false },
      routeSuggestions: { shop: grid(0, 0) },
    });
    await w.driver();
    await w.order(1, grid(1, 0));
    const lock = await holdShopLock(w.location);
    try {
      const run = w.store.plan(w.location);
      expect(await settlesWithin(run, 2000)).toBe(true);
      expect(await run).toEqual({ status: 'OFF', changed: false });
    } finally {
      await lock.release();
    }
  });

  it('switched off with a hold left, the planner still takes the shop lock and clears it', async () => {
    const w = await world();
    await w.driver();
    const a = await w.order(1, grid(1, 0));
    await w.command({ type: 'HOLD', orderId: a.id });
    await db
      .updateTable('locations')
      .set({
        settings: JSON.stringify({
          autoDispatch: { enabled: false },
          routeSuggestions: { shop: grid(0, 0) },
        }),
      })
      .where('id', '=', w.location)
      .execute();
    const lock = await holdShopLock(w.location);
    const run = w.store.plan(w.location);
    try {
      expect(await settlesWithin(run, 300)).toBe(false);
    } finally {
      await lock.release();
    }
    expect(await run).toEqual({ status: 'OFF', changed: true });
    expect(
      await db
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', w.location)
        .execute(),
    ).toEqual([]);
  });
});
