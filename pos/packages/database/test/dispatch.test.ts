import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, type KyselyPlugin } from 'kysely';
import type { DispatchCommand, OrderSnapshot } from '@cassidys/contracts';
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
import { DispatchQueries } from '../src/delivery/dispatch-queries';
import { OutboxQueue } from '../src/outbox/queue';
import { readyDriver, settleDriverBank } from './helpers/ready-driver';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('atomic grouped dispatch', () => {
  let db: Db,
    url: string,
    menuId: string,
    orders: OrderStore,
    shifts: DriverShiftStore,
    store: DispatchStore;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
  const run = (command: DispatchCommand, key: string = systemIdGen.next()) =>
    store.execute(location, command, { actor, key, canManage: true });
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_dispatch');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    shifts = new DriverShiftStore(db, clock, systemIdGen);
    store = new DispatchStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  async function fixture(count = 2, paymentStatus: OrderSnapshot['paymentStatus'] = 'UNPAID') {
    const employeeId = systemIdGen.next(),
      shiftId = systemIdGen.next();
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
      { type: 'OPEN', shiftId, employeeId, bankCents: 2005 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    // Q-82: a driver leaves only clocked in and with a bank.
    const { drawerId } = await readyDriver(db, {
      locationId: location,
      shiftId,
      employeeId,
      clock,
    });
    const snapshots: OrderSnapshot[] = [];
    for (let i = 0; i < count; i++) {
      // Store-layer fixture: a confirmed, priced READY delivery. Lifecycle rules have separate exhaustive tests.
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId: location,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: { type: 'DELIVERY' },
        fulfillmentStatus: 'READY',
        paymentStatus,
        displayNumber: i + 1,
        businessDate: '2026-11-08',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.now().toISOString(),
        submittedAt: clock.now().toISOString(),
        createdBy: actor,
        createdAt: clock.now().toISOString(),
        updatedAt: clock.now().toISOString(),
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
      // Avoid the per-day display-number constraint across independent test groups.
      snapshot.displayNumber = null;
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
      snapshots.push(snapshot);
    }
    const depart = {
      type: 'DEPART' as const,
      runId: systemIdGen.next(),
      shiftId,
      expectedShiftVersion: 1,
      stops: snapshots.map((s) => ({ orderId: s.id, expectedRevision: s.revision })),
    };
    return { employeeId, shiftId, drawerId, snapshots, depart };
  }
  it('holds failed stops for manager resolution, then retries in a different run without corrupting the old attempt', async () => {
    const f = await fixture(1),
      other = await fixture(1),
      id = f.snapshots[0]!.id;
    await run(f.depart);
    const report = {
      type: 'REPORT_FAILURE' as const,
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
      reason: 'No answer',
    };
    const self = {
      actor: { ...actor, employeeId: f.employeeId },
      canManage: false,
      key: 'failure-report',
    };
    expect(await store.execute(location, report, self)).toEqual({
      runId: f.depart.runId,
      version: 2,
    });
    expect(await store.execute(location, report, self)).toEqual({
      runId: f.depart.runId,
      version: 2,
    });
    expect(await orders.get(id)).toMatchObject({
      revision: 3,
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
      quote: f.snapshots[0]!.quote,
    });
    await expect(
      run({ type: 'RETURN', runId: f.depart.runId, expectedVersion: 2 }),
    ).rejects.toMatchObject({ kind: 'UNDELIVERED_STOPS' });
    await expect(
      run({
        type: 'DELIVER',
        runId: f.depart.runId,
        expectedVersion: 2,
        orderId: id,
        expectedRevision: 3,
      }),
    ).rejects.toMatchObject({ kind: 'STOP_FAILED' });
    const retry = {
      type: 'RESOLVE_RETRY' as const,
      runId: f.depart.runId,
      expectedVersion: 2,
      orderId: id,
      expectedRevision: 3,
      reason: 'Customer reached; food ready',
      foodReady: true as const,
    };
    await expect(
      store.execute(location, retry, { ...self, key: 'forbidden-resolution' }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await run(retry, 'resolve-retry');
    expect(await orders.get(id)).toMatchObject({
      revision: 4,
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      quote: f.snapshots[0]!.quote,
    });
    const next = { ...other.depart, stops: [{ orderId: id, expectedRevision: 4 }] };
    await run(next);
    await run({ type: 'RETURN', runId: f.depart.runId, expectedVersion: 3 });
    expect(await store.get(location, f.depart.runId)).toMatchObject({
      status: 'RETURNED',
      stops: [
        { deliveredAt: null, failure: { reason: 'No answer' }, resolution: { outcome: 'RETRY' } },
      ],
    });
    expect(await store.get(location, next.runId)).toMatchObject({
      status: 'DEPARTED',
      stops: [{ deliveredAt: null }],
    });
    expect(
      await db
        .selectFrom('delivery_run_stops')
        .select('run_id')
        .where('order_id', '=', id)
        .where('active', '=', true)
        .execute(),
    ).toEqual([{ run_id: next.runId }]);
    expect(await run(retry, 'resolve-retry')).toEqual({ runId: f.depart.runId, version: 3 });
    expect((await orders.events(id)).map((e) => e.event.type)).toEqual([
      'OrderDrafted',
      'OrderOutForDelivery',
      'OrderDeliveryFailed',
      'OrderDeliveryRetryAuthorized',
      'OrderOutForDelivery',
    ]);
  });
  it('cancels failed stops without refunding paid orders and rejects resolution before a report', async () => {
    const f = await fixture(1, 'PAID'),
      id = f.snapshots[0]!.id;
    await run(f.depart);
    const resolve = {
      type: 'RESOLVE_CANCEL' as const,
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
      reason: 'Customer cancelled',
    };
    await expect(run(resolve)).rejects.toMatchObject({ kind: 'FAILURE_REQUIRED' });
    await run({ ...resolve, type: 'REPORT_FAILURE', reason: 'Customer refused' });
    await run({ ...resolve, expectedVersion: 2, expectedRevision: 3 });
    await run({ type: 'RETURN', runId: f.depart.runId, expectedVersion: 3 });
    expect(await orders.get(id)).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'PAID',
      quote: f.snapshots[0]!.quote,
    });
    expect((await store.get(location, f.depart.runId))?.stops[0]?.resolution?.outcome).toBe(
      'CANCEL',
    );
  });
  it('freezes resolved stop details and hides contact information after a later edit', async () => {
    const f = await fixture(1),
      id = f.snapshots[0]!.id;
    await run(f.depart);
    const failure = {
      type: 'REPORT_FAILURE' as const,
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
      reason: 'No answer',
    };
    await run(failure);
    await run({
      ...failure,
      type: 'RESOLVE_RETRY',
      expectedVersion: 2,
      expectedRevision: 3,
      reason: 'Confirmed ready',
      foodReady: true,
    });
    const current = await orders.get(id);
    if (!current) throw new Error('Missing fixture');
    const fulfillment = {
      ...current.fulfillment,
      note: 'Private instructions for the new attempt',
    };
    await orders.revise(id, 4, {
      snapshot: { ...current, revision: 5, fulfillment },
      events: [{ type: 'FulfillmentSet', fulfillment }],
      actor,
      occurredAt: clock.now(),
    });
    const detail = await new DispatchQueries(db, clock).get(location, f.depart.runId, f.employeeId);
    expect(detail?.orders).toEqual([
      expect.objectContaining({
        revision: 4,
        fulfillmentStatus: 'READY',
        totalCents: 0,
        customer: null,
        note: null,
        location: null,
      }),
    ]);
  });
  it('rolls back reports and resolutions on outbox failure and rejects racing resolutions', async () => {
    const f = await fixture(1),
      id = f.snapshots[0]!.id;
    await run(f.depart);
    const report = {
      type: 'REPORT_FAILURE' as const,
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
      reason: 'No answer',
    };
    const resolve = {
      ...report,
      type: 'RESOLVE_CANCEL' as const,
      expectedVersion: 2,
      expectedRevision: 3,
      reason: 'Manager cancelled',
    };
    for (const command of [report, resolve]) {
      const before = await store.get(location, f.depart.runId);
      const snapshot = await orders.get(id);
      const events = await orders.events(id);
      const original = OutboxQueue.enqueue.bind(OutboxQueue);
      const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'dispatch.changed') throw new Error('late outbox failure');
        return original(trx, input);
      });
      try {
        await expect(run(command, command.type)).rejects.toThrow('late outbox failure');
      } finally {
        spy.mockRestore();
      }
      expect(await store.get(location, f.depart.runId)).toEqual(before);
      expect(await orders.get(id)).toEqual(snapshot);
      expect(await orders.events(id)).toEqual(events);
      expect(
        await db
          .selectFrom('delivery_events')
          .select('id')
          .where('command_key', '=', command.type)
          .execute(),
      ).toEqual([]);
      if (command.type === 'REPORT_FAILURE') await run(report, command.type);
    }
    const outcomes = await Promise.allSettled([
      run(resolve, 'cancel-race'),
      run({ ...resolve, type: 'RESOLVE_RETRY', foodReady: true }, 'retry-race'),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((o) => o.status === 'rejected')).toMatchObject({
      reason: { kind: 'CONFLICT' },
    });
    expect(await orders.events(id)).toHaveLength(4);
    expect((await store.get(location, f.depart.runId))?.version).toBe(3);
    await expect(
      run({ ...report, reason: 'Different reason' }, 'REPORT_FAILURE'),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });
  it('rejects incomplete failure and active resolution rows at the database boundary', async () => {
    const f = await fixture(1),
      id = f.snapshots[0]!.id;
    await run(f.depart);
    await expect(
      db
        .updateTable('delivery_run_stops')
        .set({ failed_at: clock.now() })
        .where('order_id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    await run({
      type: 'REPORT_FAILURE',
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
      reason: 'No answer',
    });
    await expect(
      db
        .updateTable('delivery_run_stops')
        .set({
          resolved_at: clock.now(),
          resolution: 'RETRY',
          resolution_reason: 'Ready',
          resolved_snapshot: '{}',
        })
        .where('order_id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('departs three stops atomically, survives restart replay and preserves price/payment', async () => {
    const f = await fixture(3);
    const [a, b] = await Promise.all([
      run(f.depart, 'depart-three'),
      run(f.depart, 'depart-three'),
    ]);
    expect(a).toEqual({ runId: f.depart.runId, version: 1 });
    expect(b).toEqual(a);
    const current = await store.get(location, f.depart.runId);
    expect(
      (await shifts.roster(location)).drivers.find((d) => d.employeeId === f.employeeId)?.shift,
    ).toMatchObject({ activeRunId: f.depart.runId });
    expect(current?.stops.map((s) => s.orderId)).toEqual(f.snapshots.map((s) => s.id));
    for (const s of f.snapshots) {
      expect(await orders.get(s.id)).toMatchObject({
        revision: 2,
        fulfillmentStatus: 'OUT_FOR_DELIVERY',
        paymentStatus: 'UNPAID',
        quote: s.quote,
      });
      expect((await orders.events(s.id)).at(-1)?.event.type).toBe('OrderOutForDelivery');
    }
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new DispatchStore(restarted, clock, systemIdGen).execute(location, f.depart, {
          actor,
          key: 'depart-three',
          canManage: true,
        }),
      ).toEqual(a);
    } finally {
      await restarted.destroy();
    }
    await expect(
      run({ ...f.depart, stops: f.depart.stops.slice(0, 1) }, 'depart-three'),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    const events = await db
      .selectFrom('delivery_events')
      .selectAll()
      .where('run_id', '=', f.depart.runId)
      .execute();
    expect(events).toHaveLength(1);
    await expect(
      sql`DELETE FROM delivery_events WHERE run_id=${f.depart.runId}`.execute(db),
    ).rejects.toMatchObject({ code: '23001' });
    const message = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'dispatch.changed')
      .execute();
    expect(message.some((m) => JSON.stringify(m.payload) === JSON.stringify(a))).toBe(true);
  });
  it('accepts only one competing assignment and guards shift changes while the driver is away', async () => {
    const f = await fixture();
    const other = await fixture(1);
    const results = await Promise.allSettled([
      run(f.depart),
      run({ ...f.depart, runId: systemIdGen.next(), shiftId: other.shiftId }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = await db
      .selectFrom('delivery_runs as r')
      .innerJoin('delivery_run_stops as s', 's.run_id', 'r.id')
      .select('r.shift_id')
      .where('r.status', '=', 'DEPARTED')
      .where('s.order_id', '=', f.snapshots[0]!.id)
      .executeTakeFirstOrThrow();
    await expect(
      shifts.execute(
        location,
        { type: 'CLOSE', shiftId: winner.shift_id, expectedVersion: 1 },
        { actor, key: systemIdGen.next(), canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'ACTIVE_RUN' });
    await expect(
      shifts.execute(
        location,
        {
          type: 'AVAILABILITY',
          shiftId: winner.shift_id,
          expectedVersion: 1,
          availability: 'UNAVAILABLE',
        },
        { actor, key: systemIdGen.next(), canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'ACTIVE_RUN' });
    await expect(run({ ...other.depart, shiftId: winner.shift_id })).rejects.toMatchObject({
      kind: 'DRIVER_BUSY',
    });
  });
  it('rolls back every order, assignment and receipt on late outbox failure or stale membership', async () => {
    const f = await fixture();
    const original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
      if (input.eventType === 'dispatch.changed') throw new Error('dispatch outbox unavailable');
      return original(trx, input);
    });
    try {
      await expect(run(f.depart)).rejects.toThrow('dispatch outbox unavailable');
    } finally {
      spy.mockRestore();
    }
    expect(await store.get(location, f.depart.runId)).toBeUndefined();
    for (const s of f.snapshots) expect(await orders.get(s.id)).toEqual(s);
    await expect(
      run({
        ...f.depart,
        stops: f.depart.stops.map((s, i) => ({ ...s, expectedRevision: i === 1 ? 9 : 1 })),
      }),
    ).rejects.toMatchObject({ kind: 'ORDER_CHANGED' });
    expect(
      await db
        .selectFrom('delivery_events')
        .select('id')
        .where('run_id', '=', f.depart.runId)
        .execute(),
    ).toEqual([]);
    for (const s of f.snapshots) expect(await orders.events(s.id)).toHaveLength(1);
  });
  it('delivers explicitly, rejects premature return and releases assignments only on confirmed return', async () => {
    const f = await fixture(1),
      s = f.snapshots[0]!;
    await run(f.depart);
    await expect(
      run({ type: 'RETURN', runId: f.depart.runId, expectedVersion: 1 }),
    ).rejects.toMatchObject({ kind: 'UNDELIVERED_STOPS' });
    const deliver = {
      type: 'DELIVER' as const,
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: s.id,
      expectedRevision: 2,
    };
    const self = {
      actor: { ...actor, employeeId: f.employeeId },
      canManage: false,
      key: 'self-deliver',
    };
    expect(await store.execute(location, deliver, self)).toEqual({
      runId: f.depart.runId,
      version: 2,
    });
    await expect(
      run({ ...deliver, expectedVersion: 2, expectedRevision: 3 }),
    ).rejects.toMatchObject({ kind: 'STOP_DELIVERED' });
    await run({ type: 'RETURN', runId: f.depart.runId, expectedVersion: 2 }, 'return');
    expect(await store.get(location, f.depart.runId)).toMatchObject({
      status: 'RETURNED',
      version: 3,
    });
    expect(await store.execute(location, deliver, self)).toEqual({
      runId: f.depart.runId,
      version: 2,
    });
    await expect(run(f.depart)).rejects.toMatchObject({ kind: 'CONFLICT' });
    expect(await orders.get(s.id)).toMatchObject({
      fulfillmentStatus: 'DELIVERED',
      paymentStatus: 'UNPAID',
      quote: s.quote,
    });
    expect(
      await db
        .selectFrom('delivery_run_stops')
        .select('active')
        .where('run_id', '=', f.depart.runId)
        .execute(),
    ).toEqual([{ active: false }]);
    // Q-82: the shift had a bank, so it closes after settlement.
    await settleDriverBank(db, {
      locationId: location,
      shiftId: f.shiftId,
      clock,
      drawerId: f.drawerId,
    });
    await shifts.execute(
      location,
      { type: 'CLOSE', shiftId: f.shiftId, expectedVersion: 1 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    expect(await shifts.get(location, f.shiftId)).toMatchObject({
      status: 'CLOSED',
      bankCents: 2005,
    });
  });
  it('rejects foreign runs, coworker access, stale shifts and ineligible drivers', async () => {
    const f = await fixture(1);
    await expect(
      store.execute(location, f.depart, {
        actor: { ...actor, employeeId: f.employeeId },
        key: 'driver-depart',
        canManage: false,
      }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(run({ ...f.depart, expectedShiftVersion: 9 })).rejects.toMatchObject({
      kind: 'SHIFT_CHANGED',
    });
    await db
      .updateTable('employees')
      .set({ active: false })
      .where('id', '=', f.employeeId)
      .execute();
    await expect(run(f.depart)).rejects.toMatchObject({ kind: 'DRIVER_UNAVAILABLE' });
    await db
      .updateTable('employees')
      .set({ active: true })
      .where('id', '=', f.employeeId)
      .execute();
    await run(f.depart);
    expect(await store.get(systemIdGen.next(), f.depart.runId)).toBeUndefined();
    await expect(
      store.execute(
        location,
        { type: 'RETURN', runId: f.depart.runId, expectedVersion: 1 },
        { actor, key: 'coworker', canManage: false },
      ),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
  });
  it('backs active assignments with database constraints and refuses ordinary fulfillment bypass', async () => {
    const f = await fixture(1),
      second = await fixture(1);
    await run(f.depart);
    await run(second.depart);
    const order = await orders.get(f.snapshots[0]!.id);
    if (!order) throw new Error('Missing fixture');
    await expect(
      orders.revise(order.id, order.revision, {
        snapshot: { ...order, revision: order.revision + 1, fulfillmentStatus: 'DELIVERED' },
        events: [{ type: 'OrderDelivered' }],
        actor,
        occurredAt: clock.now(),
      }),
    ).rejects.toMatchObject({ name: 'OrderDispatchConflictError' });
    expect((await orders.get(order.id))?.fulfillmentStatus).toBe('OUT_FOR_DELIVERY');
    await expect(
      db
        .insertInto('delivery_run_stops')
        .values({
          location_id: location,
          run_id: second.depart.runId,
          order_id: order.id,
          position: 2,
          delivered_at: null,
          active: true,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      db
        .insertInto('delivery_runs')
        .values({
          id: systemIdGen.next(),
          location_id: location,
          shift_id: f.shiftId,
          employee_id: f.employeeId,
          version: 1,
          status: 'DEPARTED',
          departed_at: clock.now(),
          returned_at: null,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      db
        .insertInto('delivery_runs')
        .values({
          id: systemIdGen.next(),
          location_id: location,
          shift_id: f.shiftId,
          employee_id: second.employeeId,
          version: 1,
          status: 'RETURNED',
          departed_at: clock.now(),
          returned_at: clock.now(),
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
  });
  it('serializes shift close against departure without creating a run on a closed shift', async () => {
    const f = await fixture(1);
    const results = await Promise.allSettled([
      run(f.depart),
      shifts.execute(
        location,
        { type: 'CLOSE', shiftId: f.shiftId, expectedVersion: 1 },
        { actor, key: systemIdGen.next(), canManage: true },
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const shift = await shifts.get(location, f.shiftId),
      active = await store.get(location, f.depart.runId);
    expect(shift?.status).toBe(active ? 'OPEN' : 'CLOSED');
    expect((await orders.get(f.snapshots[0]!.id))?.fulfillmentStatus).toBe(
      active ? 'OUT_FOR_DELIVERY' : 'READY',
    );
  });
  it('allows a settled delivered order to complete while another stop is still outstanding', async () => {
    const f = await fixture(2, 'PAID');
    await run(f.depart);
    const id = f.snapshots[0]!.id;
    await run({
      type: 'DELIVER',
      runId: f.depart.runId,
      expectedVersion: 1,
      orderId: id,
      expectedRevision: 2,
    });
    const delivered = await orders.get(id);
    if (!delivered) throw new Error('Missing fixture');
    await orders.revise(id, 3, {
      snapshot: { ...delivered, revision: 4, fulfillmentStatus: 'COMPLETED' },
      events: [{ type: 'OrderCompleted' }],
      actor,
      occurredAt: clock.now(),
    });
    expect((await orders.get(id))?.fulfillmentStatus).toBe('COMPLETED');
    expect(await store.get(location, f.depart.runId)).toMatchObject({
      status: 'DEPARTED',
      version: 2,
    });
    expect(
      await db
        .selectFrom('delivery_run_stops')
        .select('active')
        .where('order_id', '=', id)
        .execute(),
    ).toEqual([{ active: true }]);
  });
  it('reads the run version and stops from one snapshot during concurrent delivery', async () => {
    const f = await fixture(1);
    await run(f.depart);
    let release: () => void = () => undefined,
      announce: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heldQuery: unknown;
    const plugin: KyselyPlugin = {
      transformQuery(args) {
        if (!heldQuery && JSON.stringify(args.node).includes('delivery_runs'))
          heldQuery = args.queryId;
        return args.node;
      },
      async transformResult(args) {
        if (args.queryId === heldQuery) {
          announce();
          await resume;
        }
        return args.result;
      },
    };
    const reader = new DispatchStore(db.withPlugin(plugin), clock, systemIdGen);
    const pending = reader.get(location, f.depart.runId);
    try {
      await paused;
      await run({
        type: 'DELIVER',
        runId: f.depart.runId,
        expectedVersion: 1,
        orderId: f.snapshots[0]!.id,
        expectedRevision: 2,
      });
    } finally {
      release();
    }
    const snapshot = await pending;
    expect(snapshot?.version).toBe(1);
    expect(snapshot?.stops[0]?.deliveredAt).toBeNull();
    expect((await store.get(location, f.depart.runId))?.version).toBe(2);
  });
});
