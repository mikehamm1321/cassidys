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
 * Website orders can be scheduled past midnight (the shop may be open late). "Today" for the
 * day-of ticket and the wall ticket is the business day (cutoff 04:00), as for shifts, tips
 * and reports: an order taken at 11 PM for 12:30 AM belongs to the same open night. It gets
 * its day-of ticket at once and no wall ticket, and its kitchen start needs no new sign-in.
 * An order taken at 11 PM for tomorrow noon is still ahead.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: past-midnight scheduled tests skipped');

describe.skipIf(!base)('scheduled orders past midnight use the business day', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    paperStation = systemIdGen.next(),
    kds = systemIdGen.next(),
    printer = systemIdGen.next();
  // Friday 13 November 2026, 10:00 AM in Watsonville (PST, UTC-8).
  const clock = fakeClock('2026-11-13T18:00:00.000Z');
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
  const printed = async (orderId: string) =>
    (
      await db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .select(['t.purpose', 't.kind'])
        .where('t.order_id', '=', orderId)
        .orderBy('j.created_at')
        .orderBy('t.order_revision')
        .execute()
    ).map((r) => [r.purpose, r.kind]);
  const kitchenWork = async (orderId: string) =>
    (
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', orderId)
        .where('purpose', '=', 'PRODUCTION')
        .execute()
    ).length;
  const status = async (orderId: string) =>
    (
      await db
        .selectFrom('orders')
        .select('fulfillment_status')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).fulfillment_status;
  const openings = async () =>
    (
      await db
        .selectFrom('kitchen_day_openings')
        .select('calendar_date')
        .where('location_id', '=', loc)
        .orderBy('calendar_date')
        .execute()
    ).map((r) => r.calendar_date);
  const order = async (scheduledAt: string) => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: { type: 'PICKUP', scheduledAt },
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 2, modifiers: [] },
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

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_midnight'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'midnight_api',
        name: 'Past midnight',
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
        LOCATION_ID: 'midnight_api',
        SESSION_IDLE_SECONDS: '86400',
        SESSION_MAX_SECONDS: '86400',
        SCHEDULE_PREP_LEAD_MINUTES: '15',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now()); // Friday's first sign-in opens Friday
    await drain();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('an 11 PM order for 12:30 AM is a same-night order; one for tomorrow noon is ahead', async () => {
    clock.set('2026-11-14T07:00:00.000Z'); // Friday 11:00 PM
    const lateNight = await order('2026-11-14T08:30:00.000Z'); // Saturday 12:30 AM
    const tomorrow = await order('2026-11-14T20:00:00.000Z'); // Saturday noon
    await drain();
    // Same open night: the day-of ticket prints at once, no wall ticket.
    expect(await printed(lateNight.id)).toEqual([['SCHEDULED_PAPER', 'ORIGINAL']]);
    // Saturday noon is a later business day: wall ticket only.
    expect(await printed(tomorrow.id)).toEqual([['ADVANCE_NOTICE', 'ORIGINAL']]);

    // 12:16 AM: the kitchen start fires on its timer, with no new sign-in.
    clock.set('2026-11-14T08:16:00.000Z');
    await drain();
    expect(await status(lateNight.id)).toBe('IN_PRODUCTION');
    expect(await kitchenWork(lateNight.id)).toBeGreaterThan(0);
    expect(await printed(lateNight.id)).toEqual([['SCHEDULED_PAPER', 'ORIGINAL']]);

    // 12:20 AM: a sign-in during the same night does not open Saturday.
    clock.set('2026-11-14T08:20:00.000Z');
    staff = await refreshLogins(app, staff);
    await drain();
    expect(await openings()).toEqual(['2026-11-13']);
    expect(await printed(tomorrow.id)).toEqual([['ADVANCE_NOTICE', 'ORIGINAL']]);

    // Saturday 9 AM: the first sign-in of the business day prints Saturday's day-of tickets,
    // and nothing stale for the order already sent last night.
    clock.set('2026-11-14T17:00:00.000Z');
    staff = await refreshLogins(app, staff);
    await drain();
    expect(await openings()).toEqual(['2026-11-13', '2026-11-14']);
    expect(await printed(tomorrow.id)).toEqual([
      ['ADVANCE_NOTICE', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'ORIGINAL'],
    ]);
    expect(await printed(lateNight.id)).toEqual([['SCHEDULED_PAPER', 'ORIGINAL']]);
  });

  it('tolerates a day opened after midnight under the older calendar-day rule', async () => {
    clock.set('2026-11-14T22:00:00.000Z'); // Saturday 2 PM
    staff = await refreshLogins(app, staff);
    const sunday = await order('2026-11-16T01:00:00.000Z'); // Sunday 5 PM
    await drain();
    expect(await printed(sunday.id)).toEqual([['ADVANCE_NOTICE', 'ORIGINAL']]);
    // Before the upgrade, a sign-in at Sunday 12:30 AM keyed Sunday by its calendar date.
    await db
      .insertInto('kitchen_day_openings')
      .values({
        location_id: loc,
        calendar_date: '2026-11-15',
        opened_at: new Date('2026-11-15T08:30:00.000Z'),
        device_id: staff.deviceId,
        employee_id: staff.owner.employeeId,
      })
      .execute();
    clock.set('2026-11-15T17:00:00.000Z'); // Sunday 9 AM: first sign-in of the business day
    staff = await refreshLogins(app, staff);
    await drain();
    expect(await printed(sunday.id)).toEqual([
      ['ADVANCE_NOTICE', 'ORIGINAL'],
      ['SCHEDULED_PAPER', 'ORIGINAL'],
    ]);
  });
});
