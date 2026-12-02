import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { KitchenQueue, OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  DispatchPlanStore,
  MenuStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { ApiError } from '../src/errors';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: KDS tests skipped');
describe.skipIf(!base)('KDS API with two stations', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    make = systemIdGen.next(),
    expo = systemIdGen.next();
  let count = 0;
  const post = (
    url: string,
    payload: object,
    key = `kds-${++count}`,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...(headers ?? staff.owner.headers), 'idempotency-key': key },
    });
  const queue = async (station = make) =>
    (
      await app.inject({
        method: 'GET',
        url: `/v1/kitchen/tickets?station=${station}`,
        headers: staff.owner.headers,
      })
    ).json<KitchenQueue>();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_kitchen'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'kitchen_api',
        name: 'Kitchen test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(loc);
    menu.hours = {};
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, menu, { updatedBy: null });
    await menus.publish(loc);
    for (const id of [make, expo]) {
      await db
        .insertInto('kitchen_stations')
        .values({
          id,
          location_id: loc,
          name: id === make ? 'Make' : 'Expo',
          mode: 'KDS',
          primary_printer_id: null,
          backup_printer_id: null,
          enabled: true,
        })
        .execute();
      await db
        .insertInto('routing_rules')
        .values({
          id: systemIdGen.next(),
          location_id: loc,
          station_id: id,
          target_type: 'ALL',
          target_id: null,
        })
        .execute();
    }
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'kitchen_api' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  async function fire() {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [
          {
            lineId: 'pizza',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 2,
            modifiers: [],
          },
        ],
        couponCodes: [],
      },
    });
    expect(created.statusCode).toBe(201);
    const order = created.json<OrderSnapshot>();
    expect((await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 })).statusCode).toBe(
      200,
    );
    expect(
      (await post(`/v1/orders/${order.id}/fulfillment`, { expectedRevision: 2, action: 'FIRE' }))
        .statusCode,
    ).toBe(200);
    return order.id;
  }
  it('requires authentication and refuses unknown stations', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/kitchen/stations' })).statusCode).toBe(401);
    const stations = await app.inject({
      method: 'GET',
      url: '/v1/kitchen/stations',
      headers: staff.owner.headers,
    });
    expect(stations.statusCode).toBe(200);
    expect(stations.json<{ stations: unknown[] }>().stations).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/kitchen/tickets?station=${systemIdGen.next()}`,
          headers: staff.owner.headers,
        })
      ).statusCode,
    ).toBe(404);
  });
  it('keeps station bumps independent and requires permission and idempotency', async () => {
    const id = await fire();
    const a = (await queue()).tickets.find((t) => t.orderId === id)!;
    const b = (await queue(expo)).tickets.find((t) => t.orderId === id)!;
    expect(a.order.lines[0]?.quantity).toBe(2);
    const body = { ticketId: a.id, expectedVersion: 1, action: 'BUMP' };
    expect(
      (await post('/v1/kitchen/events', body, undefined, staff.cashier.headers)).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/kitchen/events',
          payload: body,
          headers: staff.owner.headers,
        })
      ).statusCode,
    ).toBe(400);
    const first = await post('/v1/kitchen/events', body, 'bump');
    expect(first.statusCode).toBe(200);
    await db.deleteFrom('idempotency_keys').execute();
    expect((await post('/v1/kitchen/events', body, 'bump')).json()).toEqual(first.json());
    expect((await queue(expo)).tickets.find((t) => t.id === b.id)?.status).toBe('QUEUED');
    expect(
      (await post('/v1/kitchen/events', { ...body, action: 'RECALL', expectedVersion: 2 }))
        .statusCode,
    ).toBe(200);
    expect((await queue()).tickets.find((t) => t.id === a.id)?.status).toBe('QUEUED');
    expect((await post('/v1/kitchen/events', body)).statusCode).toBe(409);
  });
  it('a bump or a recall runs the delivery planner at once; nothing else does, and it cannot fail the bump', async () => {
    const id = await fire();
    const ticket = (await queue()).tickets.find((t) => t.orderId === id)!;
    const act = (action: string, expectedVersion: number) =>
      post('/v1/kitchen/events', { ticketId: ticket.id, expectedVersion, action });
    const planner = vi.spyOn(DispatchPlanStore.prototype, 'plan');
    try {
      // The planner here has no timer: every run below is the bump's own.
      expect((await act('START', 1)).statusCode).toBe(200);
      expect(planner).toHaveBeenCalledTimes(0);
      expect((await act('BUMP', 2)).statusCode).toBe(200);
      expect(planner).toHaveBeenCalledTimes(1);
      // A bump the hub refuses (the screen was behind) changed nothing: no run.
      expect((await act('BUMP', 2)).statusCode).toBe(409);
      expect(planner).toHaveBeenCalledTimes(1);
      // The planner failing is the planner's problem: the recall is saved and answers 200.
      planner.mockRejectedValueOnce(new Error('could not plan 77 Synthetic Lane'));
      const recalled = await act('RECALL', 3);
      expect(recalled.statusCode, recalled.body).toBe(200);
      expect(recalled.body).not.toContain('Synthetic Lane');
      expect(planner).toHaveBeenCalledTimes(2);
      expect((await queue()).tickets.find((t) => t.id === ticket.id)?.status).toBe('QUEUED');
    } finally {
      planner.mockRestore();
    }
  });
  // Q-91 (owner, 2026-11-23): the kitchen's last bump is the order's Ready; a recall undoes it.
  describe('the order follows the kitchen (Q-91)', () => {
    const order = async (id: string) =>
      (
        await app.inject({ method: 'GET', url: `/v1/orders/${id}`, headers: staff.owner.headers })
      ).json<OrderSnapshot>();
    const ticketsOf = async (id: string) => ({
      a: (await queue()).tickets.find((t) => t.orderId === id)!,
      b: (await queue(expo)).tickets.find((t) => t.orderId === id)!,
    });
    const act = (ticketId: string, action: string, expectedVersion: number) =>
      post('/v1/kitchen/events', { ticketId, expectedVersion, action });
    const eventsOf = async (id: string, type: string) =>
      db
        .selectFrom('order_events')
        .select(['type', 'employee_id'])
        .where('order_id', '=', id)
        .where('type', '=', type)
        .execute();
    const ticketCount = async (id: string) =>
      (await db.selectFrom('production_tickets').select('id').where('order_id', '=', id).execute())
        .length;

    it('the last station to bump marks the order Ready, as the cook; a recall turns it back', async () => {
      const id = await fire();
      const { a, b } = await ticketsOf(id);
      expect((await act(a.id, 'BUMP', 1)).statusCode).toBe(200);
      // One station is still making it.
      expect((await order(id)).fulfillmentStatus).toBe('IN_PRODUCTION');
      expect((await act(b.id, 'BUMP', 1)).statusCode).toBe(200);
      expect((await order(id)).fulfillmentStatus).toBe('READY');
      expect(await eventsOf(id, 'OrderReady')).toEqual([
        { type: 'OrderReady', employee_id: staff.owner.employeeId },
      ]);
      const tickets = await ticketCount(id);
      // The cook takes one back: the order is being made again, and nothing new is routed.
      expect((await act(b.id, 'RECALL', 2)).statusCode).toBe(200);
      expect((await order(id)).fulfillmentStatus).toBe('IN_PRODUCTION');
      expect(await eventsOf(id, 'OrderKitchenRecalled')).toEqual([
        { type: 'OrderKitchenRecalled', employee_id: staff.owner.employeeId },
      ]);
      expect(await ticketCount(id)).toBe(tickets);
      // Bumped again: Ready again.
      expect((await act(b.id, 'BUMP', 3)).statusCode).toBe(200);
      expect((await order(id)).fulfillmentStatus).toBe('READY');
      expect(await eventsOf(id, 'OrderReady')).toHaveLength(2);
    });

    it('an order the counter already marked Ready is only bumped: no second Ready, no error', async () => {
      const id = await fire();
      const { a, b } = await ticketsOf(id);
      expect(
        (await post(`/v1/orders/${id}/fulfillment`, { expectedRevision: 3, action: 'READY' }))
          .statusCode,
      ).toBe(200);
      const attempted = vi.spyOn(app.orders!, 'fulfillment');
      try {
        expect((await act(a.id, 'BUMP', 1)).statusCode).toBe(200);
        expect((await act(b.id, 'BUMP', 1)).statusCode).toBe(200);
        // Not tried and refused: not tried.
        expect(attempted).not.toHaveBeenCalled();
      } finally {
        attempted.mockRestore();
      }
      const after = await order(id);
      expect(after.fulfillmentStatus).toBe('READY');
      expect(after.revision).toBe(4);
      expect(await eventsOf(id, 'OrderReady')).toHaveLength(1);
    });

    it('a recall after the food has left changes the ticket and leaves the order alone', async () => {
      const id = await fire();
      const { a, b } = await ticketsOf(id);
      expect((await act(a.id, 'BUMP', 1)).statusCode).toBe(200);
      expect((await act(b.id, 'BUMP', 1)).statusCode).toBe(200);
      const ready = await order(id);
      expect(ready.fulfillmentStatus).toBe('READY');
      expect(
        (
          await post(`/v1/orders/${id}/fulfillment`, {
            expectedRevision: ready.revision,
            action: 'PICKED_UP',
          })
        ).statusCode,
      ).toBe(200);
      const attempted = vi.spyOn(app.orders!, 'kitchenRecalled');
      try {
        const recalled = await act(a.id, 'RECALL', 2);
        expect(recalled.statusCode, recalled.body).toBe(200);
        expect(attempted).not.toHaveBeenCalled();
      } finally {
        attempted.mockRestore();
      }
      expect((await queue()).tickets.find((t) => t.id === a.id)?.status).toBe('QUEUED');
      expect((await order(id)).fulfillmentStatus).toBe('PICKED_UP');
      expect(await eventsOf(id, 'OrderKitchenRecalled')).toEqual([]);
    });

    it('an order changed after a bump waits for the changed tickets, not the old ones', async () => {
      const id = await fire();
      const first = await ticketsOf(id);
      expect((await act(first.a.id, 'BUMP', 1)).statusCode).toBe(200);
      const revised = await post(`/v1/orders/${id}/revise`, {
        expectedRevision: 3,
        events: [
          {
            type: 'LineAdded',
            line: {
              lineId: 'pizza2',
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          },
        ],
      });
      expect(revised.statusCode, revised.body).toBe(200);
      const changed = await ticketsOf(id);
      expect(changed.a.id).not.toBe(first.a.id);
      expect(changed.a).toMatchObject({ kind: 'MODIFIED', status: 'QUEUED' });
      // Read the change ("Got it"), then bump, at each station.
      expect((await act(changed.a.id, 'START', changed.a.version)).statusCode).toBe(200);
      expect((await act(changed.a.id, 'BUMP', changed.a.version + 1)).statusCode).toBe(200);
      expect((await order(id)).fulfillmentStatus).toBe('IN_PRODUCTION');
      expect((await act(changed.b.id, 'START', changed.b.version)).statusCode).toBe(200);
      expect((await act(changed.b.id, 'BUMP', changed.b.version + 1)).statusCode).toBe(200);
      expect((await order(id)).fulfillmentStatus).toBe('READY');
    });

    it('a terminal changing the order at the same moment does not lose the Ready: it is tried again', async () => {
      const id = await fire();
      const { a, b } = await ticketsOf(id);
      expect((await act(a.id, 'BUMP', 1)).statusCode).toBe(200);
      const racing = vi
        .spyOn(app.orders!, 'fulfillment')
        .mockRejectedValueOnce(
          ApiError.conflict('ORDER_REVISION_CONFLICT', 'changed on another terminal'),
        );
      try {
        expect((await act(b.id, 'BUMP', 1)).statusCode).toBe(200);
        expect(racing).toHaveBeenCalledTimes(2);
      } finally {
        racing.mockRestore();
      }
      expect((await order(id)).fulfillmentStatus).toBe('READY');
    });

    it('the order failing to follow never fails the bump', async () => {
      const id = await fire();
      const { a, b } = await ticketsOf(id);
      expect((await act(a.id, 'BUMP', 1)).statusCode).toBe(200);
      const orders = app.orders!;
      const broken = vi
        .spyOn(orders, 'fulfillment')
        .mockRejectedValueOnce(new Error('could not save 77 Synthetic Lane'));
      try {
        const bumped = await act(b.id, 'BUMP', 1);
        expect(bumped.statusCode, bumped.body).toBe(200);
        expect(bumped.body).not.toContain('Synthetic Lane');
        expect(broken).toHaveBeenCalledTimes(1);
        expect((await queue(expo)).tickets.find((t) => t.id === b.id)?.status).toBe('DONE');
        // The counter can still mark it Ready by hand, as before.
        expect((await order(id)).fulfillmentStatus).toBe('IN_PRODUCTION');
      } finally {
        broken.mockRestore();
      }
    });
  });
  // A3-07: "Got it" on a cancelled ticket clears it from Active, once, recorded with who.
  it('acknowledges a cancelled ticket with Got it and refuses a bump', async () => {
    const id = await fire();
    const cancel = await post(`/v1/orders/${id}/cancel`, {
      expectedRevision: 3,
      reason: 'Customer left',
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    const shown = (await queue()).tickets.find((t) => t.orderId === id)!;
    expect(shown).toMatchObject({ status: 'CANCELLED', acknowledgedAt: null });
    expect(shown.firstFiredAt).toBeDefined();
    const ack = { ticketId: shown.id, expectedVersion: shown.version, action: 'START' };
    expect((await post('/v1/kitchen/events', { ...ack, action: 'BUMP' })).statusCode).toBe(409);
    const first = await post('/v1/kitchen/events', ack);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ status: 'CANCELLED', version: shown.version + 1 });
    // A second screen's tap at the same time: the same answer, nothing written twice.
    expect((await post('/v1/kitchen/events', ack)).json()).toEqual(first.json());
    expect((await queue()).tickets.find((t) => t.id === shown.id)?.acknowledgedAt).toEqual(
      expect.any(String),
    );
    const acks = await db
      .selectFrom('production_events')
      .select(['type', 'employee_id'])
      .where('ticket_id', '=', shown.id)
      .where('type', '=', 'STARTED')
      .execute();
    expect(acks).toEqual([{ type: 'STARTED', employee_id: staff.owner.employeeId }]);
  });
});
