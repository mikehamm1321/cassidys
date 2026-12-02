import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  BusinessDayCloseSchema,
  BusinessDayReviewSchema,
  CustomerOrderHistorySchema,
  HeldMoneyKeptSchema,
  type BusinessDayReview,
  type OrderSnapshot,
} from '@cassidys/contracts';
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
import type { StaffPrincipal } from '../src/auth/service';
import { loadConfig } from '../src/config';
import { scheduledFireHandler } from '../src/orders/scheduled';
import { seedCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Review fixes to Q-79 x Q-84 and Q-81 (2026-11-22). One shop (America/Los_Angeles, cutoff
 * 04:00); the clock only moves forward, Thursday 19 to Sunday 22 November 2026.
 *  - An order taken ahead and cancelled before its day has no business day: its held money
 *    blocks the day it was cancelled on and every later close until resolved, and can be kept.
 *  - An order sent ahead whose day came but whose release failed is still open work.
 *  - An after-sale cancel counts as the cancel for "its day already covered it".
 *  - An after-sale cancel prints no kitchen paper.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('held money and open work on orders taken ahead', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    paperStation = systemIdGen.next(),
    printer = systemIdGen.next();
  const clock = fakeClock('2026-11-19T22:00:00.000Z'); // Thursday 2 PM
  const THURSDAY = '2026-11-19',
    FRIDAY = '2026-11-20',
    SATURDAY = '2026-11-21',
    SUNDAY = '2026-11-22';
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
  /** The first sign-in of a business day opens it; its morning paper goes out on the drain. */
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
  const totalOf = (o: OrderSnapshot) => (o.quote.ok ? o.quote.totalCents : -1);
  const payCredit = async (o: OrderSnapshot) => {
    const current = await get(o.id);
    const paid = await post('/v1/tenders', {
      orderId: o.id,
      expectedRevision: current.revision,
      tender: 'CREDIT',
      amountCents: totalOf(current),
    });
    expect(paid.statusCode, paid.body).toBe(201);
  };
  const cancel = async (id: string) => {
    const current = await get(id);
    const res = await post(`/v1/orders/${id}/cancel`, {
      expectedRevision: current.revision,
      reason: 'Customer called off',
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  /**
   * Note 5 (owner, 2026-11-25): the cancel route now takes counter Cash and Credit back by
   * itself. A cancelled order still holds money only when that return did not happen (the
   * undo refused or failed): this cancels through the order service alone, without the
   * route's return step, so the money stays on the order as it would then.
   */
  const cancelKeepingMoney = async (id: string) => {
    const principal = (
      await app.inject({ method: 'GET', url: '/v1/auth/session', headers: staff.owner.headers })
    ).json<StaffPrincipal>();
    const current = await get(id);
    const orders = app.orders;
    if (orders === undefined) throw new Error('the hub has no order service');
    await orders.cancel(
      id,
      { expectedRevision: current.revision, reason: 'Customer called off' },
      principal,
    );
  };
  const step = async (o: OrderSnapshot, action: string) => {
    const res = await post(`/v1/orders/${o.id}/fulfillment`, {
      expectedRevision: o.revision,
      action,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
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
  const keep = async (id: string, heldCents: number) => {
    const res = await post(`/v1/business-days/held-payments/${id}/acknowledge`, {
      heldCents,
      reason: 'Deposit kept',
    });
    expect(res.statusCode, res.body).toBe(201);
    return HeldMoneyKeptSchema.parse(res.json());
  };
  const close = async (date: string) => {
    const reviewed = await review(date);
    const res = await post('/v1/business-days/close', {
      businessDate: date,
      reviewToken: reviewed.reviewToken,
    });
    expect(res.statusCode, res.body).toBe(201);
    return BusinessDayCloseSchema.parse(res.json());
  };
  const paper = async (orderId: string) =>
    (
      await db
        .selectFrom('print_jobs as j')
        .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
        .select(['j.document'])
        .where('t.order_id', '=', orderId)
        .execute()
    ).map((r) => (r.document as { lines: { text: string }[] }).lines.map((l) => l.text).join('\n'));
  const heldOf = (r: BusinessDayReview, id: string) =>
    (r.readiness.cancelledWithPayments ?? []).find((h) => h.orderId === id);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_held_ahead'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'held_ahead_api',
        name: 'Held money ahead',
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
        LOCATION_ID: 'held_ahead_api',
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

  let saturday: OrderSnapshot, friday: OrderSnapshot, walkIn: OrderSnapshot;

  it('Thursday: two orders taken ahead hold up nothing on Thursday', async () => {
    saturday = await order('2026-11-22T02:00:00.000Z', 'Dana'); // Saturday 6 PM
    friday = await order('2026-11-21T02:00:00.000Z', 'Lee'); // Friday 6 PM
    await payCredit(saturday);
    const thursday = await review(THURSDAY);
    expect(thursday.readiness.openOrders).toBe(0);
    expect(thursday.readiness.cancelledWithPayments).toBeUndefined();
  });

  it("Thursday: the order for Saturday is in the customer's history before it has a number", async () => {
    const customerId = (await get(saturday.id)).customer?.customerId ?? '';
    const res = await app.inject({
      method: 'GET',
      url: `/v1/customers/${customerId}/orders`,
      headers: staff.owner.headers,
    });
    expect(res.statusCode, res.body).toBe(200);
    const history = CustomerOrderHistorySchema.parse(res.json());
    expect(history.orders).toEqual([
      expect.objectContaining({
        id: saturday.id,
        displayNumber: null,
        businessDate: null,
        scheduledAt: '2026-11-22T02:00:00.000Z',
      }),
    ]);
  });

  it("Friday: an order for today whose release has not run yet is open work on today's close", async () => {
    await signIn('2026-11-20T17:00:00.000Z'); // Friday 9 AM; the release is not run
    expect((await get(friday.id)).businessDate).toBeNull();
    expect((await review(FRIDAY)).readiness).toMatchObject({ openOrders: 1, ready: false });
    // Its time is after Thursday's end: never Thursday's work.
    expect((await review(THURSDAY)).readiness.openOrders).toBe(0);
    await drain();
    expect((await get(friday.id)).businessDate).toBe(FRIDAY);
    expect((await review(FRIDAY)).readiness.openOrders).toBe(1);
    await cancel(friday.id);
    expect((await review(FRIDAY)).readiness.openOrders).toBe(0);
  });

  it('Friday: paid Thursday for Saturday, cancelled Friday and its payment not taken back, blocks Friday, not Thursday', async () => {
    await cancelKeepingMoney(saturday.id);
    const cancelled = await get(saturday.id);
    expect(cancelled).toMatchObject({ businessDate: null, displayNumber: null });
    const fri = await review(FRIDAY);
    expect(fri.readiness.ready).toBe(false);
    const held = heldOf(fri, saturday.id);
    expect(held).toMatchObject({ heldCents: totalOf(saturday), blocks: true, dayClosed: false });
    expect(held?.businessDate).toBeUndefined();
    // Thursday ended before it was cancelled: its money was "taken ahead" there, not held.
    expect(heldOf(await review(THURSDAY), saturday.id)).toBeUndefined();
  });

  it('Saturday: still blocks the next close until a manager marks it kept', async () => {
    await signIn('2026-11-21T17:00:00.000Z'); // Saturday 9 AM
    await drain();
    expect((await get(saturday.id)).displayNumber).toBeNull();
    const sat = await review(SATURDAY);
    expect(heldOf(sat, saturday.id)).toMatchObject({ blocks: true, dayClosed: false });
    expect(sat.readiness.ready).toBe(false);
    const kept = await keep(saturday.id, totalOf(saturday));
    expect(kept).toMatchObject({ orderId: saturday.id, displayNumber: null });
    expect(kept.businessDate).toBeUndefined();
    expect(heldOf(await review(SATURDAY), saturday.id)?.blocks).toBe(false);
    const fri = await review(FRIDAY);
    expect(fri.readiness.ready).toBe(true);
    // Friday's close settles it; Saturday's lists it as covered and does not settle it again.
    const fridayClose = await close(FRIDAY);
    expect(fridayClose.keptMoney?.map((k) => k.orderId)).toEqual([saturday.id]);
    const after = heldOf(await review(SATURDAY), saturday.id);
    expect(after).toMatchObject({ dayClosed: true, blocks: false });
  });

  it('Saturday: a cancel after the sale prints no kitchen paper', async () => {
    walkIn = await order('2026-11-22T03:00:00.000Z', 'Pat'); // Saturday 7 PM: paper now
    await drain();
    const printed = (await paper(walkIn.id)).length;
    expect(printed).toBeGreaterThan(0);
    clock.set('2026-11-22T02:50:00.000Z'); // 6:50 PM: fired by the schedule
    await drain();
    let cur = await get(walkIn.id);
    if (cur.fulfillmentStatus === 'ACCEPTED') cur = await step(cur, 'FIRE');
    cur = await step(cur, 'READY');
    await payCredit(cur);
    cur = await step(await get(walkIn.id), 'PICKED_UP');
    await drain();
    const before = await paper(walkIn.id);
    const res = await post(`/v1/orders/${cur.id}/cancel-after-sale`, {
      expectedRevision: cur.revision,
      reason: 'Wrong order',
    });
    expect(res.statusCode, res.body).toBe(200);
    await drain();
    // The outbox repeats the paper command for it: still nothing.
    await app.orders?.releaseScheduledPaper(walkIn.id);
    const after = await paper(walkIn.id);
    expect(after.slice(before.length)).toEqual([]);
  });

  it('a cancel after the sale that was kept and closed is covered on the next close', async () => {
    const sat = await review(SATURDAY);
    expect(heldOf(sat, walkIn.id)).toMatchObject({ blocks: true, businessDate: SATURDAY });
    await keep(walkIn.id, totalOf(walkIn));
    const saturdayClose = await close(SATURDAY);
    // Saturday settles the walk-in; the ahead order was Friday's.
    expect(saturdayClose.keptMoney?.map((k) => k.orderId)).toEqual([walkIn.id]);
    await signIn('2026-11-22T17:00:00.000Z'); // Sunday 9 AM
    await drain();
    const sun = await review(SUNDAY);
    expect(heldOf(sun, walkIn.id)).toMatchObject({ dayClosed: true, blocks: false });
    expect(heldOf(sun, saturday.id)).toMatchObject({ dayClosed: true, blocks: false });
    expect(sun.readiness.ready).toBe(true);
    const sundayClose = await close(SUNDAY);
    expect(sundayClose.keptMoney).toBeUndefined();
  });
});
