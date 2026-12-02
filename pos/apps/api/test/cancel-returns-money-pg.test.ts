import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { FulfillmentStatus, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, OrderStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Notes 4 and 5 (owner, 2026-11-25).
 * 4: "It should just require a manager code to cancel IF IT WAS ALREADY SENT THROUGH AND
 *    PRINTED IN THE KITCHEN."
 * 5: "because no payment actually transacted through the system it should just have the sales
 *    and itemized ticket recorded no separate payment processing record."
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('cancelling before the food left (notes 4 and 5)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  const clock = fakeClock('2026-11-25T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_cancel_money'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'cancel_money',
        name: 'Cancel money',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'cancel_money' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  let number = 0;
  async function order(totalCents: number, status: FulfillmentStatus) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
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
  const post = (url: string, body: object, who: 'cashier' | 'manager' = 'cashier') =>
    app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: { ...staff[who].headers, 'idempotency-key': systemIdGen.next() },
    });
  const revisionOf = async (orderId: string) =>
    (
      await db
        .selectFrom('orders')
        .select('revision')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).revision;
  const pay = async (orderId: string, body: object) => {
    const res = await post('/v1/tenders', {
      orderId,
      expectedRevision: await revisionOf(orderId),
      ...body,
    });
    expect(res.statusCode, res.body).toBe(201);
  };
  const cancel = async (orderId: string, who: 'cashier' | 'manager' = 'cashier') =>
    post(
      `/v1/orders/${orderId}/cancel`,
      { expectedRevision: await revisionOf(orderId), reason: 'Customer changed their mind' },
      who,
    );
  const reversals = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['tender_type', 'amount_cents'])
      .where('order_id', '=', orderId)
      .where('reverses_payment_id', 'is not', null)
      .orderBy('amount_cents')
      .execute();

  it('note 4: an order the kitchen never got, with nothing paid, is cancelled by a cashier with no code', async () => {
    const orderId = await order(1500, 'ACCEPTED');
    const res = await cancel(orderId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<OrderSnapshot>().fulfillmentStatus).toBe('CANCELLED');
  });

  it('note 4: once the kitchen has it, or a payment is on it, a manager is still needed', async () => {
    const cooking = await order(1500, 'IN_PRODUCTION');
    const refused = await cancel(cooking);
    expect(refused.statusCode).toBe(403);
    expect(
      refused.json<{ error: { details: { permission: string } } }>().error.details,
    ).toMatchObject({ permission: 'ORDER_CANCEL' });
    const paidAhead = await order(1500, 'ACCEPTED');
    await pay(paidAhead, { tender: 'CREDIT', amountCents: 1500 });
    expect((await cancel(paidAhead)).statusCode).toBe(403);
  });

  it('note 5: a manager cancels a paid order in the kitchen; its Cash and Credit records go back by themselves', async () => {
    const orderId = await order(3000, 'IN_PRODUCTION');
    await pay(orderId, {
      tender: 'CREDIT',
      amountCents: 1000,
      dueCents: 3000,
    });
    await pay(orderId, {
      tender: 'CASH',
      amountCents: 2000,
      dueCents: 2000,
      tenderedCents: 2000,
    });
    const res = await cancel(orderId, 'manager');
    expect(res.statusCode, res.body).toBe(200);
    const after = res.json<OrderSnapshot>();
    expect(after.fulfillmentStatus).toBe('CANCELLED');
    expect(after.paymentStatus).toBe('UNPAID');
    expect(await reversals(orderId)).toEqual([
      { tender_type: 'CASH', amount_cents: -2000 },
      { tender_type: 'CARD_EXTERNAL', amount_cents: -1000 },
    ]);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['details'])
      .where('action', '=', 'TENDER_UNDONE')
      .execute();
    const mine = audit
      .map((a) => a.details as { orderId?: string; afterCancel?: boolean; reason?: string })
      .filter((d) => d.orderId === orderId);
    expect(mine).toHaveLength(2);
    expect(mine.every((d) => d.afterCancel === true && d.reason === 'MONEY_RETURNED')).toBe(true);
    // Nothing is held on the cancelled order, so the day's close has nothing to wait for.
    const tenders = await app.inject({
      method: 'GET',
      url: `/v1/orders/${orderId}/tenders`,
      headers: staff.manager.headers,
    });
    const list = tenders.json<{ payments: { undone: boolean }[] }>();
    expect(list.payments.every((p) => p.undone)).toBe(true);
  });

  it('Q-81 unchanged: a cancel after the order was picked up keeps its payment for the payment record', async () => {
    const orderId = await order(1200, 'PICKED_UP');
    await pay(orderId, { tender: 'CASH', amountCents: 1200, tenderedCents: 1200 });
    const res = await post(
      `/v1/orders/${orderId}/cancel-after-sale`,
      { expectedRevision: await revisionOf(orderId), reason: 'Wrong order' },
      'manager',
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<OrderSnapshot>().paymentStatus).toBe('PAID');
    expect(await reversals(orderId)).toEqual([]);
  });
});
