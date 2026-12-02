import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import {
  createDb,
  KitchenStore,
  MenuStore,
  OrderStore,
  OutboxQueue,
  OutboxWorker,
  resetAndMigrate,
  type Db,
  type OutboxEvent,
} from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { scheduledFireHandler } from '../src/orders/scheduled';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('scheduled firing through durable outbox', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next();
  const clock = fakeClock('2030-01-01T10:00:00.000Z');
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
    });
  const handler = () =>
    scheduledFireHandler(
      () => app.orders,
      clock,
      () => loc,
    );
  const worker = () =>
    new OutboxWorker({ queue: new OutboxQueue(db), clock, workerId: systemIdGen.next() })
      .register('*', () => undefined)
      .register('schedule', handler());
  async function scheduled(minutes = 60) {
    const response = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: {
        type: 'PICKUP',
        scheduledAt: new Date(clock.now().getTime() + minutes * 60000).toISOString(),
      },
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    const order = response.json<OrderSnapshot>();
    const submit = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 });
    expect(submit.statusCode, submit.body).toBe(200);
    return submit.json<OrderSnapshot>();
  }
  async function job(order: OrderSnapshot): Promise<OutboxEvent> {
    const jobs = await db
      .selectFrom('outbox_events')
      .selectAll()
      .where('event_type', '=', 'order.fire_due')
      .execute();
    const row = jobs.find(
      (j) =>
        (j.payload as { orderId: string; expectedRevision: number }).orderId === order.id &&
        (j.payload as { expectedRevision: number }).expectedRevision === order.revision,
    );
    expect(row).toBeDefined();
    if (!row) throw new Error('Scheduled job missing');
    return {
      id: row.id,
      locationId: row.location_id,
      topic: row.topic,
      eventType: row.event_type,
      payload: row.payload,
      attempts: row.attempts,
      createdAt: row.created_at,
      availableAt: row.available_at,
    };
  }
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_scheduled'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'scheduled_api',
        name: 'Scheduled test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        // One test reads the CANCELLED kitchen paper, so this shop prints it (D-4a: off by
        // default, see packages/database/test/cancel-tickets.test.ts).
        settings: JSON.stringify({ cancelTickets: true }),
      })
      .execute();
    const menu = placeholderMenuInput(loc);
    menu.hours = {};
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, menu, { updatedBy: null });
    await menus.publish(loc);
    const station = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({ id: station, location_id: loc, name: 'Test KDS', mode: 'KDS', enabled: true })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'scheduled_api',
        SESSION_IDLE_SECONDS: '86400',
        SESSION_MAX_SECONDS: '86400',
        SCHEDULE_PREP_LEAD_MINUTES: '15',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now());
  });
  beforeEach(async () => {
    staff = await refreshLogins(app, staff);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('audits a stable time estimate, counts each open order once across stations and excludes superseded or finished tickets', async () => {
    const second = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: second,
        location_id: loc,
        name: 'Extra estimate station',
        mode: 'KDS',
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: second,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    try {
      const make = async () => {
        const draft = await post('/v1/orders', {
          channel: 'COUNTER',
          customer: await defaultCustomer(db, loc, staff),
          fulfillment: { type: 'PICKUP' },
          cart: {
            lines: [
              {
                lineId: 'p',
                itemId: 'pizza_cheese',
                variantId: 'large',
                quantity: 1,
                modifiers: [],
              },
            ],
            couponCodes: [],
          },
        });
        expect(draft.statusCode).toBe(201);
        const accepted = await post(`/v1/orders/${draft.json<OrderSnapshot>().id}/submit`, {
          expectedRevision: 1,
        });
        expect(accepted.statusCode).toBe(200);
        return accepted.json<OrderSnapshot>();
      };
      const first = await make();
      expect(first.promise).toMatchObject({
        promisedAt: '2030-01-01T10:15:00.000Z',
        baseMinutes: 15,
        loadMinutes: 0,
        openOrders: 0,
      });
      expect(
        (
          await post(`/v1/orders/${first.id}/revise`, {
            expectedRevision: first.revision,
            events: [{ type: 'PromiseEstimated', promise: first.promise }],
          })
        ).statusCode,
      ).toBe(400);
      const fired = await post(`/v1/orders/${first.id}/fulfillment`, {
        expectedRevision: first.revision,
        action: 'FIRE',
      });
      expect(fired.statusCode).toBe(200);
      expect(fired.json<OrderSnapshot>().promise).toEqual(first.promise);
      const after = await make();
      expect(after.promise).toMatchObject({
        openOrders: 1,
        loadMinutes: 2,
        promisedAt: '2030-01-01T10:17:00.000Z',
      });
      const changed = await post(`/v1/orders/${first.id}/revise`, {
        expectedRevision: fired.json<OrderSnapshot>().revision,
        events: [
          { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'Change only the note' } },
        ],
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json<OrderSnapshot>().promise).toEqual(first.promise);
      expect((await make()).promise?.openOrders).toBe(1);
      const tickets = await db
        .selectFrom('production_tickets')
        .selectAll()
        .where('order_id', '=', first.id)
        .where('order_revision', '=', changed.json<OrderSnapshot>().revision)
        .execute();
      expect(tickets).toHaveLength(2);
      expect(tickets.every((t) => t.promised_at?.toISOString() === first.promise?.promisedAt)).toBe(
        true,
      );
      const kitchen = new KitchenStore(db, clock, systemIdGen);
      // These are changed tickets: a cook acknowledges them ("Got it", START) first (R-08).
      const bump = async (ticket: (typeof tickets)[number]) => {
        const by = { deviceId: staff.deviceId, employeeId: staff.owner.employeeId };
        const seen = await kitchen.act({
          locationId: loc,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          action: 'START',
          key: systemIdGen.next(),
          actor: by,
        });
        return kitchen.act({
          locationId: loc,
          ticketId: ticket.id,
          expectedVersion: seen.version,
          action: 'BUMP',
          key: systemIdGen.next(),
          actor: by,
        });
      };
      await bump(tickets[0]!);
      expect((await make()).promise?.openOrders).toBe(1);
      await bump(tickets[1]!);
      expect((await make()).promise?.openOrders).toBe(0);
      const acceptedEvent = await db
        .selectFrom('order_events')
        .select('payload')
        .where('order_id', '=', first.id)
        .where('type', '=', 'OrderSubmitted')
        .executeTakeFirstOrThrow();
      expect(acceptedEvent.payload).toMatchObject({ promise: first.promise });
    } finally {
      await db
        .updateTable('kitchen_stations')
        .set({ enabled: false })
        .where('id', '=', second)
        .execute();
    }
  });
  it('waits until exactly scheduled minus lead, then fires once with a durable key and unchanged money', async () => {
    const order = await scheduled(),
      event = await job(order);
    expect(event.availableAt.getTime()).toBe(
      Date.parse(order.fulfillment.scheduledAt ?? '') - 15 * 60000,
    );
    const pump = worker();
    clock.advanceMinutes(44);
    await pump.runOnce();
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('ACCEPTED');
    clock.advanceMinutes(1);
    await pump.runOnce();
    const fired = await app.orders?.get(order.id);
    expect(fired?.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(fired?.quote).toEqual(order.quote);
    await Promise.all([handler()(event), handler()(event)]);
    const events = await db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', order.id)
      .where('type', '=', 'OrderFired')
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ scheduledFireKey: event.id });
    expect(events[0]?.device_id).toBe('hub-scheduler');
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', order.id)
        .execute(),
    ).toHaveLength(1);
  });
  it('makes old jobs harmless after rescheduling or cancelling, including duplicate delivery', async () => {
    const order = await scheduled(),
      old = await job(order);
    const changed = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: 2,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: {
            ...order.fulfillment,
            scheduledAt: new Date(clock.now().getTime() + 120 * 60000).toISOString(),
          },
        },
      ],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const revised = changed.json<OrderSnapshot>();
    expect(revised.promise).toMatchObject({
      basis: 'SCHEDULED',
      promisedAt: revised.fulfillment.scheduledAt,
    });
    expect(revised.promise?.promisedAt).not.toBe(order.promise?.promisedAt);
    const estimates = await db
      .selectFrom('order_events')
      .select('payload')
      .where('order_id', '=', order.id)
      .where('type', '=', 'PromiseEstimated')
      .execute();
    expect(estimates).toHaveLength(1);
    expect(estimates[0]?.payload).toMatchObject({ promise: revised.promise });
    const next = await job(revised);
    clock.advanceMinutes(45);
    await handler()(old);
    expect((await app.orders?.get(order.id))?.revision).toBe(3);
    expect(
      (
        await post(`/v1/orders/${order.id}/cancel`, {
          expectedRevision: 3,
          reason: 'Changed plans',
        })
      ).statusCode,
    ).toBe(200);
    clock.advanceMinutes(60);
    await handler()(next);
    await handler()(next);
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('CANCELLED');
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', order.id)
        .execute(),
    ).toHaveLength(0);
  });
  it('a restarted worker catches overdue work and competing handlers produce one fire', async () => {
    const order = await scheduled(20),
      event = await job(order);
    clock.advanceMinutes(30);
    await Promise.all([handler()(event), handler()(event)]);
    await worker().runOnce();
    expect((await app.orders?.get(order.id))?.revision).toBe(3);
    expect(
      await db
        .selectFrom('order_events')
        .select('id')
        .where('order_id', '=', order.id)
        .where('type', '=', 'OrderFired')
        .execute(),
    ).toHaveLength(1);
  });
  it('does not acknowledge routing failure as success and can recover after configuration repair', async () => {
    const order = await scheduled(15),
      event = await job(order);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    try {
      await expect(handler()(event)).rejects.toMatchObject({ code: 'KITCHEN_ROUTING_INCOMPLETE' });
      expect((await app.orders?.get(order.id))?.revision).toBe(2);
    } finally {
      await db
        .updateTable('routing_rules')
        .set({ enabled: true })
        .where('location_id', '=', loc)
        .execute();
    }
    await handler()(event);
    expect((await app.orders?.get(order.id))?.fulfillmentStatus).toBe('IN_PRODUCTION');
  });
  it('backfills pre-T10 accepted future orders on startup without duplicating existing jobs', async () => {
    const order = await scheduled(),
      old = await job(order);
    // Isolated test database: simulate an order accepted before scheduling existed.
    await db.deleteFrom('outbox_events').where('id', '=', old.id).execute();
    for (let i = 0; i < 2; i++) {
      const restarted = buildApp({
        config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'scheduled_api' }),
        db,
        clock,
        outbox: { enabled: false },
      });
      try {
        await restarted.ready();
      } finally {
        await restarted.close();
      }
    }
    const restored = await job(order);
    expect(restored.availableAt).toEqual(old.availableAt);
    const jobs = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'order.fire_due')
      .execute();
    expect(
      jobs.filter((j) => (j.payload as { orderId: string }).orderId === order.id),
    ).toHaveLength(1);
  });
  it('prints Friday orders once at Friday sign-in, then releases KDS without another paper copy', async () => {
    const printer = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: loc,
        name: 'Morning fake',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    await db
      .updateTable('kitchen_stations')
      .set({ mode: 'BOTH', primary_printer_id: printer })
      .where('location_id', '=', loc)
      .execute();
    const friday = new Date('2030-01-04T18:00:00Z');
    const order = await scheduled((friday.getTime() - clock.now().getTime()) / 60000);
    const paper = () =>
      db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .where('t.purpose', '!=', 'ADVANCE_NOTICE') // wall tickets: advance-ticket-pg.test.ts
        .selectAll('j')
        .where('t.order_id', '=', order.id)
        .orderBy('j.created_at')
        .execute();
    const station = await db
      .selectFrom('kitchen_stations')
      .select('id')
      .where('location_id', '=', loc)
      .executeTakeFirstOrThrow();
    const kitchen = new KitchenStore(db, clock, systemIdGen);
    await worker().runOnce();
    await worker().runOnce();
    expect(await paper()).toHaveLength(0);
    clock.advanceMinutes(
      (new Date('2030-01-04T08:00:00Z').getTime() - clock.now().getTime()) / 60000,
    );
    await worker().runOnce();
    expect(await paper()).toHaveLength(0);
    const counter = new OrderStore(db, clock, systemIdGen);
    const beforeMorning = await counter.activeKitchenOrderCount(loc);
    staff = await refreshLogins(app, staff);
    await worker().runOnce();
    await worker().runOnce();
    const first = await paper();
    expect(first).toHaveLength(1);
    expect(await counter.activeKitchenOrderCount(loc)).toBe(beforeMorning);
    expect(JSON.stringify(first[0]?.document)).toContain('SCHEDULED');
    expect(JSON.stringify(first[0]?.document)).toContain('2030-01-04');
    expect(JSON.stringify(first[0]?.document)).toContain('PROMISED 18:00');
    expect((await kitchen.queue(loc, station.id)).tickets.some((t) => t.orderId === order.id)).toBe(
      false,
    );
    await Promise.all([refreshLogins(app, staff), refreshLogins(app, staff)]);
    await app.orders?.reconcileSchedules();
    await worker().runOnce();
    await worker().runOnce();
    expect(await paper()).toHaveLength(1);
    await db
      .updateTable('print_jobs')
      .set({ status: 'UNKNOWN' })
      .where('id', '=', first[0]!.id)
      .execute();
    clock.advanceMinutes(585);
    await worker().runOnce();
    await worker().runOnce();
    expect(
      (await kitchen.queue(loc, station.id)).tickets.filter((t) => t.orderId === order.id),
    ).toHaveLength(1);
    expect(await paper()).toHaveLength(1);
    expect((await paper())[0]?.status).toBe('UNKNOWN');
    staff = await refreshLogins(app, staff);
    const current = (await app.orders!.get(order.id))!;
    const changed = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: current.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { ...current.fulfillment, note: 'ALLERGY: sesame' },
        },
      ],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    await worker().runOnce();
    await worker().runOnce();
    expect(await paper()).toHaveLength(2);
    expect(JSON.stringify((await paper()).map((j) => j.document))).toContain('MODIFIED');
    const cancel = await post(`/v1/orders/${order.id}/cancel`, {
      expectedRevision: changed.json<OrderSnapshot>().revision,
      reason: 'Test cancellation',
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    await worker().runOnce();
    await worker().runOnce();
    expect(await paper()).toHaveLength(3);
    expect(JSON.stringify((await paper()).map((j) => j.document))).toContain('CANCELLED');
  });
  it('filters scheduled orders before the page limit and returns the durable kitchen start time', async () => {
    const future = await scheduled(20),
      event = await job(future);
    clock.advanceMinutes(1);
    const immediate = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: { type: 'PICKUP' },
      cart: future.cart,
    });
    expect(immediate.statusCode).toBe(201);
    expect(
      (
        await post(`/v1/orders/${immediate.json<OrderSnapshot>().id}/submit`, {
          expectedRevision: 1,
        })
      ).statusCode,
    ).toBe(200);
    const list = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=ACCEPTED&scheduled=ONLY&limit=1',
      headers: staff.owner.headers,
    });
    expect(list.statusCode).toBe(200);
    const orders = list.json<{
      orders: { id: string; scheduledFireAt: string; scheduleIssue: null }[];
    }>().orders;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      id: future.id,
      scheduledFireAt: event.availableAt.toISOString(),
      scheduleIssue: null,
    });
  });
  it('uses shop calendar dates through DST, excludes cancelled future orders, and prints later same-day orders', async () => {
    await db
      .updateTable('locations')
      .set({ timezone: 'America/Los_Angeles' })
      .where('id', '=', loc)
      .execute();
    // Location numbering config is loaded at hub startup; keep this in-process fixture
    // aligned when it changes the database time zone without restarting the hub.
    app.location = { ...app.location, timeZone: 'America/Los_Angeles' };
    clock.advanceMinutes(
      (new Date('2030-03-10T07:30:00Z').getTime() - clock.now().getTime()) / 60000,
    );
    staff = await refreshLogins(app, staff); // Saturday 23:30 local; Sunday UTC.
    // Sunday 04:30 after spring-forward: the next business day (cutoff 04:00), so it waits for
    // Sunday's first sign-in. (An order for 03:30 would belong to Saturday's open night.)
    const sunday = await scheduled(240);
    const board = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=ACCEPTED&scheduled=ONLY',
      headers: staff.owner.headers,
    });
    expect(
      board.json<{ orders: OrderSummary[] }>().orders.find((o) => o.id === sunday.id)
        ?.scheduleTimeZone,
    ).toBe('America/Los_Angeles');
    const cancelled = await scheduled(260);
    expect(
      (
        await post(`/v1/orders/${cancelled.id}/cancel`, {
          expectedRevision: cancelled.revision,
          reason: 'Before morning release',
        })
      ).statusCode,
    ).toBe(200);
    const count = async (id: string) =>
      (
        await db
          .selectFrom('print_jobs as j')
          .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
          .where('t.purpose', '!=', 'ADVANCE_NOTICE') // wall tickets: advance-ticket-pg.test.ts
          .select('j.id')
          .where('t.order_id', '=', id)
          .execute()
      ).length;
    await worker().runOnce();
    await worker().runOnce();
    expect(await count(sunday.id)).toBe(0);
    clock.advanceMinutes(60); // Sunday 00:30, before the 04:00 business-date cutoff.
    // Still Saturday's business day: a sign-in now does not open Sunday (business-day rule,
    // 2026-11-11; this sign-in used to open the calendar Sunday).
    staff = await refreshLogins(app, staff);
    await worker().runOnce();
    await worker().runOnce();
    expect(await count(sunday.id)).toBe(0);
    clock.advanceMinutes(160); // Sunday 04:10 PDT, after the cutoff; 04:15 kitchen start not due.
    const failed = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin: '9999' },
    });
    expect(failed.statusCode).toBe(401);
    await worker().runOnce();
    expect(await count(sunday.id)).toBe(0);
    staff = await refreshLogins(app, staff);
    await worker().runOnce();
    await worker().runOnce();
    expect(await count(sunday.id)).toBe(1);
    expect(await count(cancelled.id)).toBe(0);
    const late = await scheduled(180);
    await worker().runOnce();
    await worker().runOnce();
    expect(await count(late.id)).toBe(1);
    const doc = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .where('t.purpose', '!=', 'ADVANCE_NOTICE') // wall tickets: advance-ticket-pg.test.ts
      .select('j.document')
      .where('t.order_id', '=', sunday.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(doc.document)).toContain('2030-03-10 04:30');
    await db.updateTable('locations').set({ timezone: 'UTC' }).where('id', '=', loc).execute();
    app.location = { ...app.location, timeZone: 'UTC' };
  });
  it('surfaces morning routing failures and recovers without losing or duplicating the paper command', async () => {
    const order = await scheduled(120);
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    try {
      await worker().runOnce();
      await worker().runOnce();
      const board = await app.inject({
        method: 'GET',
        url: '/v1/orders?status=ACCEPTED&scheduled=ONLY',
        headers: staff.owner.headers,
      });
      expect(
        board.json<{ orders: OrderSummary[] }>().orders.find((o) => o.id === order.id)
          ?.scheduleIssue,
      ).toBe('Morning paper release retrying');
    } finally {
      await db
        .updateTable('routing_rules')
        .set({ enabled: true })
        .where('location_id', '=', loc)
        .execute();
    }
    clock.advanceMinutes(5);
    await worker().runOnce();
    await worker().runOnce();
    const paper = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .where('t.purpose', '!=', 'ADVANCE_NOTICE') // wall tickets: advance-ticket-pg.test.ts
      .select('j.id')
      .where('t.order_id', '=', order.id)
      .execute();
    expect(paper).toHaveLength(1);
    const board = await app.inject({
      method: 'GET',
      url: '/v1/orders?status=ACCEPTED&scheduled=ONLY',
      headers: staff.owner.headers,
    });
    expect(
      board.json<{ orders: OrderSummary[] }>().orders.find((o) => o.id === order.id)?.scheduleIssue,
    ).toBeNull();
  });

  // M10-T05 (playbook clock/DST): on the fall-back night 1:30 AM happens twice. Each order
  // keeps its own instant: they go to the kitchen an hour apart, each at its own time.
  it('fires each 1:30 AM of the fall-back night at its own time', async () => {
    await db
      .updateTable('locations')
      .set({ timezone: 'America/Los_Angeles' })
      .where('id', '=', loc)
      .execute();
    app.location = { ...app.location, timeZone: 'America/Los_Angeles' };
    try {
      clock.advanceMinutes(
        (new Date('2030-11-03T07:45:00Z').getTime() - clock.now().getTime()) / 60000,
      );
      staff = await refreshLogins(app, staff); // Sunday 00:45 PDT
      const first = await scheduled(45); // 08:30Z = 1:30 AM PDT
      const second = await scheduled(105); // 09:30Z = 1:30 AM PST, after the clocks go back
      // Each goes to the kitchen the prep lead (15 minutes) before its own instant.
      const lead = (await job(first)).availableAt.getTime() - Date.parse('2030-11-03T08:30:00Z');
      expect(lead).toBe(-15 * 60_000);
      expect(
        (await job(second)).availableAt.getTime() - (await job(first)).availableAt.getTime(),
      ).toBe(60 * 60_000);
      const status = async (order: OrderSnapshot) =>
        (
          await app.inject({
            method: 'GET',
            url: `/v1/orders/${order.id}`,
            headers: staff.owner.headers,
          })
        ).json<OrderSnapshot>().fulfillmentStatus;
      const runAt = async (iso: string) => {
        clock.advanceMinutes((Date.parse(iso) - clock.now().getTime()) / 60000);
        staff = await refreshLogins(app, staff);
        await worker().runOnce();
        await worker().runOnce();
      };
      await runAt(new Date(Date.parse('2030-11-03T08:30:00Z') + lead + 60_000).toISOString());
      expect(await status(first)).toBe('IN_PRODUCTION');
      expect(await status(second)).toBe('ACCEPTED'); // the second 1:30 has not come yet
      await runAt(new Date(Date.parse('2030-11-03T09:30:00Z') + lead + 60_000).toISOString());
      expect(await status(second)).toBe('IN_PRODUCTION');
    } finally {
      await db.updateTable('locations').set({ timezone: 'UTC' }).where('id', '=', loc).execute();
      app.location = { ...app.location, timeZone: 'UTC' };
    }
  });
});
