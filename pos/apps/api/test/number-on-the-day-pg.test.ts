import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayReviewSchema,
  type BusinessDayReview,
  type OrderSnapshot,
  type OrderSummary,
} from '@cassidys/contracts';
import {
  createDb,
  JournalExportStore,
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
import { firstOrderCheck } from '../src/orders/first-order';
import { scheduledFireHandler } from '../src/orders/scheduled';
import { seedCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Q-79 (owner, 2026-11-22): "it depends on what time the order is for, for example if it is a
 * later order, but its the first ticket printed out, it should read ticket #1 for thursday, and
 * count towards thursday's sales." An order belongs to the business day it is made on and takes
 * its number from that day's counter when its ticket first goes out that day (the morning
 * paper at the first sign-in, or the kitchen send, whichever comes first).
 *
 * One shop in Watsonville (America/Los_Angeles, cutoff 04:00); the clock only moves forward.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('an order taken ahead is numbered on the day it is made (Q-79)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    paperStation = systemIdGen.next(),
    printer = systemIdGen.next();
  // Thursday 19 November 2026, 2:00 PM local.
  const clock = fakeClock('2026-11-19T22:00:00.000Z');
  const THURSDAY = '2026-11-19',
    SATURDAY = '2026-11-21',
    SUNDAY = '2026-11-22';
  const SATURDAY_SIX_PM = '2026-11-22T02:00:00.000Z';
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
    });
  const get = async (id: string) =>
    (
      await app.inject({ method: 'GET', url: `/v1/orders/${id}`, headers: staff.owner.headers })
    ).json<OrderSnapshot>();
  const drain = async () => {
    for (let i = 0; i < 4; i++)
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
  /** The first sign-in of a business day opens it (and releases its morning paper). */
  const signIn = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
  };
  const order = async (scheduledAt: string | undefined, name = 'Dana'): Promise<OrderSnapshot> => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await seedCustomer(db, loc, staff, { name }),
      fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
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
  const payCredit = async (o: OrderSnapshot) => {
    const current = await get(o.id);
    const paid = await post('/v1/tenders', {
      orderId: o.id,
      expectedRevision: current.revision,
      tender: 'CREDIT',
      amountCents: current.quote.ok ? current.quote.totalCents : 0,
    });
    expect(paid.statusCode, paid.body).toBe(201);
  };
  const review = async (date: string): Promise<BusinessDayReview> => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/business-days/review?date=${date}`,
      headers: staff.owner.headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    return BusinessDayReviewSchema.parse(res.json());
  };
  const counter = async (date: string) =>
    (
      await db
        .selectFrom('order_counters')
        .select('last_number')
        .where('location_id', '=', loc)
        .where('business_date', '=', date)
        .executeTakeFirst()
    )?.last_number ?? 0;
  const paper = async (orderId: string) =>
    (
      await db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .select(['j.document'])
        .where('t.order_id', '=', orderId)
        .where('t.purpose', '=', 'SCHEDULED_PAPER')
        .orderBy('j.created_at')
        .execute()
    ).map((r) => (r.document as { lines: { text: string }[] }).lines.map((l) => l.text).join('\n'));
  const totalOf = (o: OrderSnapshot) => (o.quote.ok ? o.quote.totalCents : -1);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_number_day'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'number_day_api',
        name: 'Number on the day',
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
    await db
      .insertInto('kitchen_stations')
      .values({
        id: paperStation,
        location_id: loc,
        name: 'Make',
        mode: 'PAPER',
        enabled: true,
        primary_printer_id: printer,
        backup_printer_id: null,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: paperStation,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'number_day_api',
        SESSION_IDLE_SECONDS: '604800',
        SESSION_MAX_SECONDS: '604800',
        SCHEDULE_PREP_LEAD_MINUTES: '15',
        CARD_PAYMENTS: 'off',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now());
    await drain();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  let saturday: OrderSnapshot;
  let sundayFive: OrderSnapshot, sundaySix: OrderSnapshot, cancelled: OrderSnapshot;

  it('Thursday: an order for Saturday 6 PM has no number and no day after Send', async () => {
    const before = await counter(THURSDAY);
    saturday = await order(SATURDAY_SIX_PM, 'Dana');
    expect(saturday.fulfillmentStatus).toBe('ACCEPTED');
    expect(saturday.displayNumber).toBeNull();
    expect(saturday.businessDate).toBeNull();
    expect(saturday.submittedAt).not.toBeNull();
    expect(await counter(THURSDAY)).toBe(before);
    // The board names it by its day, time and customer until it has a number.
    const board = (
      await app.inject({
        method: 'GET',
        url: '/v1/orders?scheduled=ONLY',
        headers: staff.owner.headers,
      })
    ).json<{ orders: OrderSummary[] }>();
    expect(board.orders.find((o) => o.id === saturday.id)).toMatchObject({
      displayNumber: null,
      businessDate: null,
      customerName: 'Dana',
    });
    await drain();
    expect((await get(saturday.id)).displayNumber).toBeNull();
  });

  it('Thursday: an order for later today is numbered at Send, after midnight before 04:00 too', async () => {
    // Thursday 9:00 PM, and Friday 1:30 AM (still Thursday's business day).
    const tonight = await order('2026-11-20T05:00:00.000Z');
    const lateNight = await order('2026-11-20T09:30:00.000Z');
    expect(tonight.businessDate).toBe(THURSDAY);
    expect(lateNight.businessDate).toBe(THURSDAY);
    expect(lateNight.displayNumber).toBe((tonight.displayNumber ?? 0) + 1);
    // Started tonight: made today, numbers unchanged.
    for (const o of [tonight, lateNight]) {
      const fired = await post(`/v1/orders/${o.id}/fulfillment`, {
        expectedRevision: o.revision,
        action: 'FIRE',
      });
      expect(fired.statusCode, fired.body).toBe(200);
      expect(fired.json<OrderSnapshot>().displayNumber).toBe(o.displayNumber);
    }
  });

  it('Thursday: two orders for Sunday and one cancelled before its day take no number', async () => {
    sundaySix = await order('2026-11-23T02:00:00.000Z', 'Sam'); // Sunday 6 PM, taken first
    sundayFive = await order('2026-11-23T01:00:00.000Z', 'Lee'); // Sunday 5 PM
    cancelled = await order('2026-11-23T03:00:00.000Z', 'Pat'); // Sunday 7 PM
    for (const o of [sundaySix, sundayFive, cancelled]) expect(o.displayNumber).toBeNull();
  });

  it('Thursday: money taken ahead is its own line on the close, and not in sales', async () => {
    await payCredit(saturday);
    const thursday = await review(THURSDAY);
    const t = thursday.report.totals;
    expect(t.sales.orders).toBe(2); // tonight's two, not Saturday's
    expect(thursday.otherDays).toEqual({
      takenAhead: { orders: 1, cents: totalOf(saturday), cashCents: 0 },
      paidEarlier: { orders: 0, cents: 0, cashCents: 0 },
    });
    expect(t.tenders.credit.netCents).toBe(totalOf(saturday));
    // Recorded payments less what was taken ahead plus what was paid earlier is what was
    // paid on today's sales (tonight's two are not paid).
    expect(
      t.tenders.shopNetCents -
        (thursday.otherDays?.takenAhead.cents ?? NaN) +
        (thursday.otherDays?.paidEarlier.cents ?? NaN),
    ).toBe(0);
    // Only tonight's two are open; an order for a later day never holds up today's close.
    expect(thursday.readiness.openOrders).toBe(2);
  });

  it('Friday: cancelling an order before its day gives it no number', async () => {
    await signIn('2026-11-20T17:00:00.000Z'); // Friday 9 AM
    await drain();
    const current = await get(cancelled.id);
    const res = await post(`/v1/orders/${cancelled.id}/cancel`, {
      expectedRevision: current.revision,
      reason: 'Customer called off',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<OrderSnapshot>()).toMatchObject({ displayNumber: null, businessDate: null });
    await drain();
    expect(await counter('2026-11-20')).toBe(0);
    expect((await get(saturday.id)).displayNumber).toBeNull();
  });

  it('Saturday: the first sign-in prints its paper as #1 for Saturday; the next counter order is #2', async () => {
    await signIn('2026-11-21T17:00:00.000Z'); // Saturday 9 AM
    await drain();
    const numbered = await get(saturday.id);
    expect(numbered).toMatchObject({
      displayNumber: 1,
      businessDate: SATURDAY,
      fulfillmentStatus: 'ACCEPTED',
    });
    expect((await paper(saturday.id))[0]).toContain('#1');
    const walkIn = await order(undefined, 'Walk-in');
    expect(walkIn).toMatchObject({ displayNumber: 2, businessDate: SATURDAY });
  });

  it('Saturday: a repeated paper command and the 5:45 PM kitchen send number nothing again', async () => {
    const numbered = await get(saturday.id);
    // The outbox delivers the paper command again.
    await app.orders?.releaseScheduledPaper(saturday.id);
    const again = await get(saturday.id);
    expect(again.revision).toBe(numbered.revision);
    expect(again.displayNumber).toBe(1);
    clock.set('2026-11-22T01:45:00.000Z'); // Saturday 5:45 PM
    await drain();
    const fired = await get(saturday.id);
    expect(fired.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(fired).toMatchObject({ displayNumber: 1, businessDate: SATURDAY });
    expect(await counter(SATURDAY)).toBe(2);
  });

  it("Saturday's close has the sale, with its payment as paid earlier, to the cent", async () => {
    const saturdayReview = await review(SATURDAY);
    const saturdayClose = saturdayReview.report.totals;
    expect(saturdayClose.sales.orders).toBe(2);
    expect(saturdayReview.otherDays).toEqual({
      takenAhead: { orders: 0, cents: 0, cashCents: 0 },
      paidEarlier: { orders: 1, cents: totalOf(saturday), cashCents: 0 },
    });
    // Nothing recorded on Saturday; the sale is paid by Thursday's money.
    expect(saturdayClose.tenders.shopNetCents).toBe(0);
    const walkIn = await db
      .selectFrom('orders')
      .select('total_cents')
      .where('location_id', '=', loc)
      .where('business_date', '=', SATURDAY)
      .where('id', '!=', saturday.id)
      .executeTakeFirstOrThrow();
    expect(saturdayClose.sales.totalCents).toBe(totalOf(saturday) + (walkIn.total_cents ?? 0));
    // Thursday reads the same as before: the sale did not move back to it.
    const thursday = await review(THURSDAY);
    expect(thursday.report.totals.sales.orders).toBe(2);
    expect(thursday.otherDays?.takenAhead.cents).toBe(totalOf(saturday));
  });

  it('Sunday: two orders released at the same sign-in get consecutive numbers, in time order', async () => {
    await signIn('2026-11-22T17:00:00.000Z'); // Sunday 9 AM
    await drain();
    const five = await get(sundayFive.id),
      six = await get(sundaySix.id);
    expect([five.displayNumber, six.displayNumber]).toEqual([1, 2]);
    expect(five.businessDate).toBe(SUNDAY);
    expect(six.businessDate).toBe(SUNDAY);
    expect((await get(cancelled.id)).displayNumber).toBeNull();
    expect(await counter(SUNDAY)).toBe(2);
  });

  it("the bookkeeper's journal books the sale on Saturday; Thursday holds the money as a credit", async () => {
    clock.set('2026-11-22T18:00:00.000Z'); // Sunday 10 AM: Thursday and Saturday are finished
    const { days } = await new JournalExportStore(db).export(
      loc,
      { from: THURSDAY, to: SATURDAY },
      clock.now(),
    );
    const day = (date: string) => days.find((d) => d.entry.date === date)?.entry.lines ?? [];
    const credits = (date: string) =>
      day(date)
        .filter((l) => l.account === 'CUSTOMER_CREDITS')
        .reduce((n, l) => n + l.creditCents - l.debitCents, 0);
    const total = totalOf(saturday);
    // Thursday: the card money came in, owed to the customer until the pizza is made.
    expect(credits(THURSDAY)).toBe(total);
    // Saturday: the sale, paid by that credit.
    expect(credits(SATURDAY)).toBe(-total);
    for (const date of [THURSDAY, SATURDAY]) {
      const lines = day(date);
      expect(lines.reduce((n, l) => n + l.debitCents, 0)).toBe(
        lines.reduce((n, l) => n + l.creditCents, 0),
      );
    }
  });

  // Rare: numbered, then moved to a later day before it is made. The database never lets an
  // assigned business date change, so it keeps its number and its day (and its sale's day).
  it('a numbered order moved to a later day keeps its number and day', async () => {
    const six = await get(sundaySix.id);
    const moved = await post(`/v1/orders/${six.id}/revise`, {
      expectedRevision: six.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-24T02:00:00.000Z' }, // Monday
        },
      ],
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json<OrderSnapshot>()).toMatchObject({ displayNumber: 2, businessDate: SUNDAY });
    expect(await counter(SUNDAY)).toBe(2);
  });

  it('a customer whose only earlier order is sent but not yet numbered is not a first-timer', async () => {
    const customer = await seedCustomer(db, loc, staff, { name: 'Robin' });
    const ahead = await post('/v1/orders', {
      channel: 'COUNTER',
      customer,
      fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-25T02:00:00.000Z' }, // Tuesday
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(ahead.statusCode, ahead.body).toBe(201);
    const aheadId = ahead.json<OrderSnapshot>().id;
    const sent = await post(`/v1/orders/${aheadId}/submit`, { expectedRevision: 1 });
    expect(sent.json<OrderSnapshot>().displayNumber).toBeNull();
    const customerId = (await get(aheadId)).customer?.customerId ?? '';
    const check = firstOrderCheck(db, loc);
    clock.set('2026-11-22T18:00:00.000Z');
    const later = { id: systemIdGen.next(), createdAt: clock.now().toISOString() };
    expect(await check(customerId, later)).toBe(false);
    // ...and the order itself still is the first one.
    expect(
      await check(customerId, { id: aheadId, createdAt: (await get(aheadId)).createdAt }),
    ).toBe(true);
  });
});

describe.skipIf(!base)(
  'continuous numbering: an order taken ahead also takes its number on its day',
  () => {
    let db: Db, app: FastifyInstance, staff: StaffFixture;
    const loc = systemIdGen.next();
    const clock = fakeClock('2026-11-19T22:00:00.000Z'); // Thursday 2 PM
    const post = (url: string, payload: object) =>
      app.inject({
        method: 'POST',
        url,
        payload,
        headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
      });
    const send = async (scheduledAt?: string) => {
      const created = await post('/v1/orders', {
        channel: 'COUNTER',
        customer: await seedCustomer(db, loc, staff),
        fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
        cart: {
          lines: [
            { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
          ],
          couponCodes: [],
        },
      });
      expect(created.statusCode, created.body).toBe(201);
      const sent = await post(`/v1/orders/${created.json<OrderSnapshot>().id}/submit`, {
        expectedRevision: 1,
      });
      expect(sent.statusCode, sent.body).toBe(200);
      return sent.json<OrderSnapshot>();
    };
    beforeAll(async () => {
      db = createDb({
        connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_number_cont'),
      });
      await resetAndMigrate(db);
      await db
        .insertInto('locations')
        .values({
          id: loc,
          slug: 'number_cont_api',
          name: 'Continuous numbers',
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
      app = buildApp({
        config: loadConfig({
          NODE_ENV: 'test',
          LOCATION_ID: 'number_cont_api',
          SESSION_IDLE_SECONDS: '604800',
          SESSION_MAX_SECONDS: '604800',
          ORDER_NUMBERING: 'CONTINUOUS',
        }),
        db,
        clock,
        outbox: { enabled: false },
      });
      await app.ready();
      staff = await seedStaff(db, app, loc, clock.now());
    });
    afterAll(async () => {
      await app.close();
      await db.destroy();
    });

    it('numbers from the one counter, on the day the order is made', async () => {
      const first = await send();
      const ahead = await send('2026-11-22T02:00:00.000Z'); // Saturday 6 PM
      const second = await send();
      expect(first.displayNumber).toBe(1);
      expect(ahead).toMatchObject({ displayNumber: null, businessDate: null });
      expect(second).toMatchObject({ displayNumber: 2, businessDate: '2026-11-19' });
      clock.set('2026-11-21T17:00:00.000Z'); // Saturday 9 AM, first sign-in
      staff = await refreshLogins(app, staff);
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
      const numbered = (
        await app.inject({
          method: 'GET',
          url: `/v1/orders/${ahead.id}`,
          headers: staff.owner.headers,
        })
      ).json<OrderSnapshot>();
      // The continuous counter's next number, and Saturday as its day (never the sentinel).
      expect(numbered).toMatchObject({ displayNumber: 3, businessDate: '2026-11-21' });
      expect(await send()).toMatchObject({ displayNumber: 4, businessDate: '2026-11-21' });
    });
  },
);
