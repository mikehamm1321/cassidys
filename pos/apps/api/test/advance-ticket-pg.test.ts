import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  MenuStore,
  OutboxQueue,
  OutboxWorker,
  resetAndMigrate,
  type Db,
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

/**
 * Owner request 2026-11-09: an order taken for a later day prints a ticket for the wall the
 * moment it is taken (the day and time on top), so the shop knows ahead and prepares extra
 * dough and help; the existing day-of ticket still prints that morning (Q-33). A change before
 * the day prints the whole order again to replace the wall copy; a cancellation says to take
 * it down. Wall tickets go to paper stations only: never kitchen screens or kitchen work.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: advance ticket tests skipped');

interface Printed {
  purpose: string;
  kind: string;
  text: string;
}

describe.skipIf(!base)('advance tickets for orders taken ahead (owner request)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    paperStation = systemIdGen.next(),
    kds = systemIdGen.next(),
    printer = systemIdGen.next();
  // Tuesday 10 November 2026, 11:00 AM in Watsonville.
  const clock = fakeClock('2026-11-10T19:00:00.000Z');
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
    });
  const drain = async () => {
    for (let i = 0; i < 3; i++)
      await new OutboxWorker({ queue: new OutboxQueue(db), clock, workerId: systemIdGen.next() })
        .register('*', () => undefined)
        .register(
          'schedule',
          scheduledFireHandler(
            () => app.orders,
            clock,
            () => loc,
          ),
        )
        .runOnce();
  };
  const printed = async (orderId: string): Promise<Printed[]> =>
    (
      await db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .select(['t.purpose', 't.kind', 'j.document', 'j.created_at'])
        .where('t.order_id', '=', orderId)
        .orderBy('j.created_at')
        .orderBy('t.order_revision')
        .execute()
    ).map((r) => ({
      purpose: r.purpose,
      kind: r.kind,
      text: (r.document as { lines: { text: string }[] }).lines.map((l) => l.text).join('\n'),
    }));
  const kitchenWork = async (orderId: string) =>
    (
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', orderId)
        .where('purpose', '=', 'PRODUCTION')
        .execute()
    ).length;
  const order = async (scheduledAt: string | undefined, quantity = 10) => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const submitted = await post(`/v1/orders/${created.json<OrderSnapshot>().id}/submit`, {
      expectedRevision: 1,
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    return submitted.json<OrderSnapshot>();
  };
  const setQuantity = async (o: OrderSnapshot, quantity: number) => {
    const res = await post(`/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        {
          type: 'LineChanged',
          lineId: 'p',
          line: {
            lineId: 'p',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity,
            modifiers: [],
          },
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
  };
  const at = (iso: string) => {
    clock.set(iso);
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_advance'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'advance_api',
        name: 'Advance tickets',
        timezone: 'America/Los_Angeles',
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
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: loc,
        name: 'Kitchen printer',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    for (const [id, name, mode] of [
      [paperStation, 'Make', 'PAPER'],
      [kds, 'Expo', 'KDS'],
    ] as const) {
      await db
        .insertInto('kitchen_stations')
        .values({
          id,
          location_id: loc,
          name,
          mode,
          enabled: true,
          primary_printer_id: mode === 'PAPER' ? printer : null,
          backup_printer_id: null,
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
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'advance_api',
        SESSION_IDLE_SECONDS: '86400',
        SESSION_MAX_SECONDS: '86400',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now());
    await drain(); // Tuesday's sign-in opened Tuesday
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('an order for Friday prints a wall ticket the moment it is taken, and no kitchen work', async () => {
    // Friday 13 November, 5:30 PM in Watsonville.
    const friday = await order('2026-11-14T01:30:00.000Z');
    await drain();
    const tickets = await printed(friday.id);
    expect(tickets.map((t) => [t.purpose, t.kind])).toEqual([['ADVANCE_NOTICE', 'ORIGINAL']]);
    expect(tickets[0]?.text).toMatch(/^ADVANCE ORDER\nFRI NOV 13\n5:30 PM\n/);
    expect(tickets[0]?.text).toContain('10 ITEMS');
    expect(await kitchenWork(friday.id)).toBe(0);
    await drain();
    expect(await printed(friday.id)).toHaveLength(1); // a repeated command prints nothing more
  });

  it('a change before the day replaces the wall ticket; a price-only change does not', async () => {
    const o = await order('2026-11-14T02:00:00.000Z', 6);
    await drain();
    at('2026-11-11T20:00:00.000Z'); // Wednesday
    staff = await refreshLogins(app, staff);
    const changed = await setQuantity(o, 8);
    await drain();
    const tickets = await printed(o.id);
    expect(tickets.map((t) => t.kind)).toEqual(['ORIGINAL', 'MODIFIED']);
    expect(tickets[1]?.text).toContain('CHANGED: REPLACE THE TICKET ON THE WALL');
    expect(tickets[1]?.text).toContain('8x');
    // A note to the customer about the price is not kitchen content: no new wall ticket.
    const same = await setQuantity(changed, 8);
    expect(same.revision).toBeGreaterThan(changed.revision);
    await drain();
    expect(await printed(o.id)).toHaveLength(2);
  });

  const cancelTickets = (on: boolean) =>
    db
      .updateTable('locations')
      .set({ settings: JSON.stringify(on ? { cancelTickets: true } : {}) })
      .where('id', '=', loc)
      .execute();

  it('with cancel tickets on, a cancellation before the day prints a ticket saying to take it down', async () => {
    await cancelTickets(true);
    try {
      const o = await order('2026-11-14T03:00:00.000Z', 3);
      await drain();
      const res = await post(`/v1/orders/${o.id}/cancel`, {
        expectedRevision: o.revision,
        reason: 'Customer called to cancel',
      });
      expect(res.statusCode, res.body).toBe(200);
      await drain();
      const tickets = await printed(o.id);
      expect(tickets.map((t) => t.kind)).toEqual(['ORIGINAL', 'CANCELLED']);
      expect(tickets[1]?.text).toContain('CANCELLED: TAKE IT OFF THE WALL');
    } finally {
      await cancelTickets(false);
    }
  });

  // Wave 20, owner note 4 (D-4a): "no ticket should print out when an order is cancelled".
  it('by default a cancellation before the day prints nothing; the wall ticket is marked cancelled', async () => {
    const o = await order('2026-11-14T03:30:00.000Z', 3);
    await drain();
    const res = await post(`/v1/orders/${o.id}/cancel`, {
      expectedRevision: o.revision,
      reason: 'Customer called to cancel',
    });
    expect(res.statusCode, res.body).toBe(200);
    await drain();
    expect((await printed(o.id)).map((t) => t.kind)).toEqual(['ORIGINAL']);
    const wall = await db
      .selectFrom('production_tickets')
      .select(['kind', 'status'])
      .where('order_id', '=', o.id)
      .where('purpose', '=', 'ADVANCE_NOTICE')
      .orderBy('order_revision')
      .execute();
    expect(wall).toEqual([
      { kind: 'ORIGINAL', status: 'CANCELLED' },
      { kind: 'CANCELLED', status: 'CANCELLED' },
    ]);
  });

  it('orders for later today and orders for now print no wall ticket', async () => {
    at('2026-11-11T20:00:00.000Z'); // Wednesday noon
    staff = await refreshLogins(app, staff);
    const tonight = await order('2026-11-12T03:00:00.000Z'); // Wednesday 7 PM
    const now = await order(undefined);
    // Even if the wall-ticket step runs before the day-of ticket, an order for today gets none.
    await app.orders?.releaseAdvanceNotice(tonight.id);
    expect(await printed(tonight.id)).toEqual([]);
    await drain();
    expect((await printed(tonight.id)).map((t) => t.purpose)).toEqual(['SCHEDULED_PAPER']);
    expect((await printed(now.id)).some((t) => t.purpose === 'ADVANCE_NOTICE')).toBe(false);
  });

  const retime = async (o: OrderSnapshot, scheduledAt: string | undefined) => {
    const res = await post(`/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
        },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
  };
  const wallKinds = async (orderId: string) =>
    (await printed(orderId)).filter((t) => t.purpose === 'ADVANCE_NOTICE');

  it('an order moved to now before its day: the wall copy comes down', async () => {
    at('2026-11-11T21:00:00.000Z'); // Wednesday 1 PM
    staff = await refreshLogins(app, staff);
    const o = await order('2026-11-14T01:00:00.000Z', 4); // Friday
    await drain();
    await retime(o, undefined);
    await drain();
    const wall = await wallKinds(o.id);
    expect(wall.map((t) => t.kind)).toEqual(['ORIGINAL', 'CANCELLED']);
    expect(wall[1]?.text).toContain('TAKE IT OFF THE WALL: ORDER MOVED OR STARTED');
    expect(wall[1]?.text).not.toContain('CANCELLED:');
  });

  it('an order moved to later today: the wall copy comes down and its day-of ticket prints', async () => {
    const o = await order('2026-11-14T01:00:00.000Z', 4); // Friday
    await drain();
    await retime(o, '2026-11-12T02:00:00.000Z'); // Wednesday 6 PM
    await drain();
    const tickets = await printed(o.id);
    expect(tickets.map((t) => [t.purpose, t.kind])).toEqual([
      ['ADVANCE_NOTICE', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'ORIGINAL'],
      ['ADVANCE_NOTICE', 'CANCELLED'],
    ]);
  });

  it('an order started early by staff: the wall copy comes down', async () => {
    const o = await order('2026-11-14T01:00:00.000Z', 4); // Friday
    await drain();
    const fired = await post(`/v1/orders/${o.id}/fulfillment`, {
      expectedRevision: o.revision,
      action: 'FIRE',
    });
    expect(fired.statusCode, fired.body).toBe(200);
    await drain();
    expect((await wallKinds(o.id)).map((t) => t.kind)).toEqual(['ORIGINAL', 'CANCELLED']);
  });

  it('an order for today moved to a later day gets its wall ticket then', async () => {
    const o = await order('2026-11-12T02:30:00.000Z', 4); // Wednesday 6:30 PM
    await drain();
    await retime(o, '2026-11-15T01:00:00.000Z'); // Saturday 5 PM
    await drain();
    const wall = await wallKinds(o.id);
    expect(wall.map((t) => t.kind)).toEqual(['ORIGINAL']);
    expect(wall[0]?.text).toContain('SAT NOV 14');
  });

  it('an order cancelled before its wall ticket printed prints nothing', async () => {
    const o = await order('2026-11-14T01:00:00.000Z', 4);
    const res = await post(`/v1/orders/${o.id}/cancel`, {
      expectedRevision: o.revision,
      reason: 'Wrong day',
    });
    expect(res.statusCode, res.body).toBe(200);
    await drain();
    expect(await printed(o.id)).toEqual([]);
  });

  it('a wall ticket that cannot print shows on the Scheduled board', async () => {
    await db
      .updateTable('routing_rules')
      .set({ enabled: false })
      .where('location_id', '=', loc)
      .execute();
    try {
      const o = await order('2026-11-14T01:00:00.000Z', 2);
      await drain();
      const board = await app.inject({
        method: 'GET',
        url: '/v1/orders?status=ACCEPTED&scheduled=ONLY',
        headers: staff.owner.headers,
      });
      const row = board
        .json<{ orders: { id: string; scheduleIssue: string | null }[] }>()
        .orders.find((r) => r.id === o.id);
      expect(row?.scheduleIssue).toBe('Wall ticket retrying');
    } finally {
      await db
        .updateTable('routing_rules')
        .set({ enabled: true })
        .where('location_id', '=', loc)
        .execute();
    }
  });

  it('on the day, the day-of ticket prints as before and takes over from the wall ticket', async () => {
    at('2026-11-11T20:30:00.000Z');
    staff = await refreshLogins(app, staff);
    const o = await order('2026-11-14T00:00:00.000Z', 5); // Friday 4 PM
    await drain();
    at('2026-11-13T17:00:00.000Z'); // Friday 9 AM: the first sign-in opens the day
    staff = await refreshLogins(app, staff);
    await drain();
    expect((await printed(o.id)).map((t) => [t.purpose, t.kind])).toEqual([
      ['ADVANCE_NOTICE', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'ORIGINAL'],
    ]);
    // A change on the day goes to the day-of ticket only.
    const current = (
      await app.inject({ method: 'GET', url: `/v1/orders/${o.id}`, headers: staff.owner.headers })
    ).json<OrderSnapshot>();
    await setQuantity(current, 7);
    await drain();
    expect((await printed(o.id)).map((t) => [t.purpose, t.kind])).toEqual([
      ['ADVANCE_NOTICE', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'MODIFIED'],
    ]);
  });
});
