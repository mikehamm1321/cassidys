import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CompletedTicketResultSchema,
  type FulfillmentStatus,
  type OrderSnapshot,
} from '@cassidys/contracts';
import {
  createDb,
  hashPin,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  StaffStore,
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

/**
 * Note 12 (owner, 2026-11-25): "it should be complete ticket-cash/credit, amount, done then the
 * ticket prints." One command on a pickup or dine-in order the kitchen has: the payment, when
 * one is named, and the order walked on to COMPLETED with every usual event, all or nothing.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('Complete ticket (note 12)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cook: Record<string, string>;
  const clock = fakeClock('2026-11-25T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_complete_ticket'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'complete_ticket',
        name: 'Complete ticket',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'complete_ticket' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cook = staffHeaders(token, staff.deviceToken);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  let number = 0;
  async function order(
    totalCents: number,
    status: FulfillmentStatus,
    type: 'PICKUP' | 'DINE_IN' | 'DELIVERY' = 'PICKUP',
    scheduledAt?: string,
  ) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const fulfillment: OrderSnapshot['fulfillment'] = {
      type,
      ...(type === 'DINE_IN' ? { tableNumber: '4' } : {}),
      ...(scheduledAt === undefined ? {} : { scheduledAt }),
    };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment,
      fulfillmentStatus: status,
      paymentStatus: 'UNPAID',
      displayNumber: ++number,
      businessDate: '2026-11-25',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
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
    return id;
  }
  const complete = (
    body: object,
    headers = staff.cashier.headers,
    key: string = systemIdGen.next(),
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/tenders/complete-ticket',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const tender = (body: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/tenders',
      payload: body,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
    });
  const row = (orderId: string) =>
    db
      .selectFrom('orders')
      .select(['fulfillment_status', 'payment_status', 'revision'])
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
  const eventsOf = async (orderId: string, revision?: number) =>
    (
      await db
        .selectFrom('order_events')
        .select(['type', 'revision'])
        .where('order_id', '=', orderId)
        .orderBy('seq')
        .execute()
    )
      .filter((e) => revision === undefined || e.revision === revision)
      .map((e) => e.type);
  const payments = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['tender_type', 'amount_cents'])
      .where('order_id', '=', orderId)
      .execute();
  const code = (res: Awaited<ReturnType<typeof complete>>) =>
    res.json<{ error: { code: string } }>().error.code;

  it('a pickup in the kitchen, Cash: the payment, then Ready, Picked up and Completed in one step', async () => {
    const orderId = await order(1599, 'IN_PRODUCTION');
    const res = await complete({
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CASH', amountCents: 1599, tenderedCents: 2000 },
    });
    expect(res.statusCode).toBe(201);
    const result = CompletedTicketResultSchema.parse(res.json());
    expect(result).toMatchObject({ orderId, completed: true, remainingCents: 0, orderRevision: 3 });
    expect(result.payment).toMatchObject({ tender: 'CASH', amountCents: 1599, changeCents: 401 });
    expect(await row(orderId)).toMatchObject({
      fulfillment_status: 'COMPLETED',
      payment_status: 'PAID',
      revision: 3,
    });
    expect(await eventsOf(orderId, 2)).toEqual(['OrderCashCaptured']);
    expect(await eventsOf(orderId, 3)).toEqual(['OrderReady', 'OrderPickedUp', 'OrderCompleted']);
    expect(await payments(orderId)).toEqual([{ tender_type: 'CASH', amount_cents: 1599 }]);
  });

  it('a dine-in that is ready, Credit: Served and Completed', async () => {
    const orderId = await order(2400, 'READY', 'DINE_IN');
    const res = await complete({
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CREDIT', amountCents: 2400 },
    });
    expect(res.statusCode).toBe(201);
    expect(CompletedTicketResultSchema.parse(res.json()).completed).toBe(true);
    expect(await eventsOf(orderId, 3)).toEqual(['OrderServed', 'OrderCompleted']);
    expect(await payments(orderId)).toEqual([{ tender_type: 'CARD_EXTERNAL', amount_cents: 2400 }]);
  });

  it('already paid in full: one tap completes, with no payment', async () => {
    const orderId = await order(900, 'PICKED_UP');
    expect(
      (
        await tender({
          orderId,
          expectedRevision: 1,
          tender: 'CREDIT',
          amountCents: 900,
        })
      ).statusCode,
    ).toBe(201);
    const res = await complete({ orderId, expectedRevision: 2 });
    expect(res.statusCode).toBe(201);
    const result = CompletedTicketResultSchema.parse(res.json());
    expect(result).toMatchObject({ completed: true, remainingCents: 0, orderRevision: 3 });
    expect(result.payment).toBeUndefined();
    expect(await eventsOf(orderId, 3)).toEqual(['OrderCompleted']);
    expect(await payments(orderId)).toHaveLength(1);
  });

  it('a part payment is recorded and completes nothing', async () => {
    const orderId = await order(3000, 'READY');
    const res = await complete({
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CREDIT', amountCents: 1000, dueCents: 3000 },
    });
    expect(res.statusCode).toBe(201);
    expect(CompletedTicketResultSchema.parse(res.json())).toMatchObject({
      completed: false,
      remainingCents: 2000,
      orderRevision: 2,
    });
    expect(await row(orderId)).toMatchObject({
      fulfillment_status: 'READY',
      payment_status: 'PARTIALLY_PAID',
    });
  });

  it('money due and no payment named: refused, nothing written', async () => {
    const orderId = await order(1200, 'READY');
    const res = await complete({ orderId, expectedRevision: 1 });
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('TENDER_TICKET_PAYMENT_DUE');
    expect(await row(orderId)).toMatchObject({ fulfillment_status: 'READY', revision: 1 });
  });

  it('a scheduled order the kitchen does not have yet is refused plainly, and nothing is recorded', async () => {
    const orderId = await order(1200, 'ACCEPTED', 'PICKUP', '2026-11-25T23:00:00Z');
    const res = await complete({
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CASH', amountCents: 1200, tenderedCents: 1200 },
    });
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('TENDER_TICKET_NOT_SENT');
    expect(res.json<{ error: { message: string } }>().error.message).toMatch(/kitchen/);
    expect(await payments(orderId)).toHaveLength(0);
    expect(await row(orderId)).toMatchObject({ fulfillment_status: 'ACCEPTED', revision: 1 });
  });

  it('a delivery keeps its own steps: refused, nothing recorded', async () => {
    const orderId = await order(1200, 'READY', 'DELIVERY');
    const res = await complete({
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CREDIT', amountCents: 1200 },
    });
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('TENDER_TICKET_NOT_COMPLETABLE');
    expect(await payments(orderId)).toHaveLength(0);
  });

  it('the same press twice: one payment, one completion, the same answer', async () => {
    const orderId = await order(1500, 'IN_PRODUCTION');
    const key = systemIdGen.next();
    const body = {
      orderId,
      expectedRevision: 1,
      payment: { tender: 'CASH', amountCents: 1500, tenderedCents: 1500 },
    };
    const first = await complete(body, staff.cashier.headers, key);
    const again = await complete(body, staff.cashier.headers, key);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(await payments(orderId)).toHaveLength(1);
    expect((await eventsOf(orderId)).filter((t) => t === 'OrderCompleted')).toHaveLength(1);
  });

  it('a stale revision is refused; nobody without the payment right may use it', async () => {
    const orderId = await order(800, 'READY');
    const stale = await complete({
      orderId,
      expectedRevision: 5,
      payment: { tender: 'CREDIT', amountCents: 800 },
    });
    expect(stale.statusCode).toBe(409);
    expect(code(stale)).toBe('TENDER_CONFLICT');
    const denied = await complete(
      { orderId, expectedRevision: 1, payment: { tender: 'CREDIT', amountCents: 800 } },
      cook,
    );
    expect(denied.statusCode).toBe(403);
    expect(await row(orderId)).toMatchObject({ fulfillment_status: 'READY', revision: 1 });
  });

  it('a completed or cancelled order is not completed again', async () => {
    const orderId = await order(800, 'COMPLETED');
    const res = await complete({ orderId, expectedRevision: 1 });
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('TENDER_TICKET_NOT_COMPLETABLE');
  });
});
