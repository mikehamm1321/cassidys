import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  OrderTendersSchema,
  RecordedTenderResultSchema,
  type OrderSnapshot,
  type OrderTenders,
} from '@cassidys/contracts';
import {
  createDb,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  TenderStore,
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
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * The customer receipt's payments block reads the hub's own payment list: its paid and its
 * balance due are what `GET /orders/:id/tenders` gives the pay sheet for the same order.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('receipt payments match the pay sheet (split tenders)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_receipt_pay'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'receipt_pay',
        name: 'Receipt payments',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'receipt_pay' }),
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

  async function order(totalCents: number) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus: 'ACCEPTED',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-10',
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
  const send = async (url: string, body: object, headers = staff.cashier.headers) => {
    const res = await app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: { ...headers, 'idempotency-key': systemIdGen.next() },
    });
    expect(res.statusCode).toBe(201);
    return res.json<Record<string, unknown>>();
  };
  const sheet = async (orderId: string): Promise<OrderTenders> => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/orders/${orderId}/tenders`,
      headers: staff.cashier.headers,
    });
    expect(res.statusCode).toBe(200);
    return OrderTendersSchema.parse(res.json());
  };
  /** The receipt block next to what the pay sheet was told for the same order. */
  async function compare(orderId: string) {
    const listed = await sheet(orderId);
    const receipt = await new TenderStore(db, clock, systemIdGen).forReceipt(location, orderId);
    if (!receipt) throw new Error('Missing receipt payments');
    const standing = listed.payments.filter((p) => !p.undone);
    expect(receipt.dueCents).toBe(listed.dueCents);
    expect(receipt.paidCents).toBe(
      standing.reduce((n, p) => n + p.amountCents - p.refundedCents, 0),
    );
    expect(receipt.payments.map((p) => p.amountCents)).toEqual(standing.map((p) => p.amountCents));
    return receipt;
  }

  it('a split, cash with change then credit: paid and balance as the sheet says at each step', async () => {
    const orderId = await order(2599);
    const before = await compare(orderId);
    expect(before).toEqual({ payments: [], paidCents: 0, dueCents: 2599 });
    const cash = RecordedTenderResultSchema.parse(
      await send('/v1/tenders', {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 2599,
        tenderedCents: 2000,
      }),
    );
    const part = await compare(orderId);
    expect(part).toEqual({
      payments: [
        {
          tender: 'CASH',
          amountCents: 1000,
          tenderedCents: 2000,
          changeCents: cash.changeCents,
          refunds: [],
        },
      ],
      paidCents: 1000,
      dueCents: 1599,
    });
    expect(part.paidCents + part.dueCents).toBe(2599);
    await send('/v1/tenders', {
      orderId,
      expectedRevision: 2,
      tender: 'CREDIT',
      amountCents: 1599,
      dueCents: 1599,
    });
    const paid = await compare(orderId);
    expect(paid.payments.map((p) => [p.tender, p.amountCents, p.tenderedCents])).toEqual([
      ['CASH', 1000, 2000],
      ['CREDIT', 1599, undefined],
    ]);
    expect(paid).toMatchObject({ paidCents: 2599, dueCents: 0 });
    // Reading it again (a reprint) gives the same block and records nothing.
    expect(await compare(orderId)).toEqual(paid);
  });

  it('an undone payment is left out and the order owes it again', async () => {
    const orderId = await order(2189);
    const cash = RecordedTenderResultSchema.parse(
      await send('/v1/tenders', {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 2189,
        tenderedCents: 2500,
      }),
    );
    await send(
      '/v1/tenders/undo',
      { paymentId: cash.paymentId, orderId, expectedRevision: 2, reason: 'WRONG_BUTTON' },
      staff.manager.headers,
    );
    expect(await compare(orderId)).toEqual({ payments: [], paidCents: 0, dueCents: 2189 });
  });

  it('a refund on a completed order is its own line and comes off paid', async () => {
    const orderId = await order(2189);
    const paid = RecordedTenderResultSchema.parse(
      await send('/v1/tenders', {
        orderId,
        expectedRevision: 1,
        tender: 'CREDIT',
        amountCents: 2189,
      }),
    );
    const orders = new OrderStore(db, clock, systemIdGen);
    const snapshot = await orders.get(orderId);
    if (!snapshot) throw new Error('Missing fixture');
    await orders.revise(orderId, 2, {
      snapshot: { ...snapshot, revision: 3, fulfillmentStatus: 'COMPLETED' },
      actor: { employeeId: staff.manager.employeeId, deviceId: staff.deviceId },
      occurredAt: clock.now(),
      events: [{ type: 'OrderCompleted' }],
    });
    await send(
      '/v1/tenders/refund',
      {
        orderId,
        paymentId: paid.paymentId,
        expectedRevision: 3,
        amountCents: 500,
        reason: 'Cold pizza',
      },
      staff.manager.headers,
    );
    expect(await compare(orderId)).toEqual({
      payments: [{ tender: 'CREDIT', amountCents: 2189, refunds: [{ amountCents: 500 }] }],
      paidCents: 1689,
      dueCents: 0,
    });
  });
});
