import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RecordedTenderResultSchema, type OrderSnapshot } from '@cassidys/contracts';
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
 * M6-T06 (ADR-0014): recording Cash or Credit over HTTP. Card payments are off on this hub,
 * as at the shop: recording needs no card setup and no internet.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('recording how an order was paid (M6-T06)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cook: Record<string, string>;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_tenders'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'tenders_api',
        name: 'Tenders',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'tenders_api' }),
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

  async function order(totalCents: number, type: 'PICKUP' | 'DELIVERY' = 'PICKUP') {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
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
  const post = (body: object, headers = staff.cashier.headers, key: string = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/tenders',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const paymentStatus = async (orderId: string) =>
    (
      await db
        .selectFrom('orders')
        .select('payment_status')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).payment_status;

  it('a cashier records cash and gets the change; a repeat of the same press records nothing more', async () => {
    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.json<{ cardPayments: boolean }>().cardPayments).toBe(false);
    const orderId = await order(2189);
    const key = systemIdGen.next();
    const body = {
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 2189,
      tenderedCents: 2500,
    };
    const first = await post(body, staff.cashier.headers, key);
    expect(first.statusCode).toBe(201);
    const saved = RecordedTenderResultSchema.parse(first.json());
    expect(saved).toMatchObject({ orderId, tender: 'CASH', amountCents: 2189, changeCents: 311 });
    expect(await paymentStatus(orderId)).toBe('PAID');
    const again = await post(body, staff.cashier.headers, key);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', orderId).execute(),
    ).toHaveLength(1);
    // A new press on the paid order is refused plainly.
    const late = await post({ ...body, expectedRevision: 2 });
    expect(late.statusCode).toBe(409);
    expect(late.json<{ error: { code: string } }>().error.code).toBe('TENDER_ORDER_UNAVAILABLE');
  });

  it('records credit with who pressed it; cooks and strangers cannot', async () => {
    const orderId = await order(4250);
    const body = { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 4250 };
    // Refused at the door (the route's permission), before the store is asked.
    const refused = await post(body, cook);
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
    expect(
      (await app.inject({ method: 'POST', url: '/v1/tenders', payload: body })).statusCode,
    ).toBe(401);
    expect(await paymentStatus(orderId)).toBe('UNPAID');
    const res = await post(body, staff.manager.headers);
    expect(res.statusCode).toBe(201);
    expect(RecordedTenderResultSchema.parse(res.json())).toMatchObject({
      tender: 'CREDIT',
      changeCents: 0,
    });
    const row = await db
      .selectFrom('payments as p')
      .innerJoin('money_commands as c', 'c.id', 'p.command_id')
      .select(['p.tender_type', 'c.actor_id', 'c.device_id'])
      .where('p.order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      tender_type: 'CARD_EXTERNAL',
      actor_id: staff.manager.employeeId,
      device_id: staff.deviceId,
    });
  });

  it('answers each refusal with its own code and records nothing', async () => {
    const orderId = await order(3000);
    const body = { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 3000 };
    const code = async (over: object) => {
      const res = await post({ ...body, ...over });
      return `${String(res.statusCode)} ${res.json<{ error: { code: string } }>().error.code}`;
    };
    expect(await code({ amountCents: 2000 })).toBe('409 TENDER_AMOUNT_MISMATCH');
    expect(await code({ expectedRevision: 5 })).toBe('409 TENDER_CONFLICT');
    expect(await code({ orderId: systemIdGen.next() })).toBe('404 TENDER_NOT_FOUND');
    expect(await code({ tender: 'CASH' })).toBe('400 VALIDATION_FAILED');
    expect(await code({ tender: 'CHECK' })).toBe('400 VALIDATION_FAILED');
    expect(await code({ tipCents: 500 })).toBe('400 VALIDATION_FAILED');
    const delivery = await order(5120, 'DELIVERY');
    expect(
      await code({ orderId: delivery, tender: 'CASH', amountCents: 5120, tenderedCents: 6000 }),
    ).toBe('409 TENDER_DRIVER_COLLECTS');
    expect(await paymentStatus(orderId)).toBe('UNPAID');
    expect(await paymentStatus(delivery)).toBe('UNPAID');
  });
});
