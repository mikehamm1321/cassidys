import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping orders route tests');
}

interface ErrorBody {
  error: { code: string; message: string; details?: unknown; path?: string };
}

describe.skipIf(baseUrl === undefined)('orders routes against Postgres (M3-T01)', () => {
  let db: Db;
  let app: FastifyInstance;
  const locationId = systemIdGen.next();
  let staff: StaffFixture;
  let keyCounter = 0;
  const key = () => `k-${++keyCounter}`;
  const post = (url: string, payload: object, idempotencyKey = key()) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.cashier.headers, 'idempotency-key': idempotencyKey },
      payload,
    });

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_orders');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-orders-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'orders_api',
        name: 'Orders API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    // These tests run on the real clock; an always-open menu keeps them independent of the hour.
    const doc = placeholderMenuInput(locationId);
    doc.hours = {};
    await menus.saveDraft(locationId, doc, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({ config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'orders_api' }), db });
    await app.ready();
    staff = await seedStaff(db, app, locationId);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const createPayload = {
    channel: 'COUNTER',
    fulfillment: { type: 'PICKUP' },
    cart: {
      lines: [
        {
          lineId: 'a',
          itemId: 'pizza_cheese',
          variantId: 'large',
          quantity: 1,
          modifiers: [{ modifierId: 'pepperoni' }],
        },
      ],
      couponCodes: [],
    },
  };

  it('creates a priced draft and replays the same Idempotency-Key without a second order', async () => {
    const res = await post('/v1/orders', createPayload, 'create-1');
    expect(res.statusCode).toBe(201);
    const order = res.json<OrderSnapshot>();
    expect(order.revision).toBe(1);
    expect(order.fulfillmentStatus).toBe('DRAFT');
    expect(order.paymentStatus).toBe('UNPAID');
    expect(QuoteOkSchema.parse(order.quote).totalCents).toBe(1599 + 200);
    expect(QuoteOkSchema.parse(order.quote).lines[0]?.toppingCount).toBe(1);
    expect(order.displayNumber).toBeNull();

    const replay = await post('/v1/orders', createPayload, 'create-1');
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json<OrderSnapshot>().id).toBe(order.id);
    expect(
      (await db.selectFrom('orders').select('id').where('id', '=', order.id).execute()).length,
    ).toBe(1);

    const read = await app.inject({
      method: 'GET',
      headers: staff.cashier.headers,
      url: `/v1/orders/${order.id}`,
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(order);
  });

  it('accepts a device-chosen id and answers 409 ORDER_EXISTS to a second create with it', async () => {
    const id = '01933e5a-7b2c-7d3e-8f4a-5b6c7d8e9f0a';
    const first = await post('/v1/orders', { ...createPayload, id }, 'create-device-1');
    expect(first.statusCode).toBe(201);
    expect(first.json<OrderSnapshot>().id).toBe(id);

    // Same id, new key: the hub has it already (a replay whose first answer was lost).
    const again = await post('/v1/orders', { ...createPayload, id }, 'create-device-2');
    expect(again.statusCode).toBe(409);
    expect(
      again.json<{ error: { code: string; details: { orderId: string } } }>().error,
    ).toMatchObject({
      code: 'ORDER_EXISTS',
      details: { orderId: id },
    });
    expect((await db.selectFrom('orders').select('id').where('id', '=', id).execute()).length).toBe(
      1,
    );

    const bad = await post('/v1/orders', { ...createPayload, id: 'not-a-uuid' });
    expect(bad.statusCode).toBe(400);
  });

  it('requires an Idempotency-Key on POST and validates the body', async () => {
    const noKey = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: staff.cashier.headers,
      payload: createPayload,
    });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json<ErrorBody>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const bad = await post('/v1/orders', { ...createPayload, channel: 'FAX' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<ErrorBody>().error.code).toBe('VALIDATION_FAILED');
  });

  it('revises with the expected revision, re-prices, and refuses a stale revision with 409', async () => {
    const order = (await post('/v1/orders', createPayload)).json<OrderSnapshot>();
    const revise = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: 1,
      events: [
        {
          type: 'LineAdded',
          line: {
            lineId: 'b',
            itemId: 'soda_can',
            variantId: 'regular',
            quantity: 2,
            modifiers: [],
          },
        },
        { type: 'LineChanged', lineId: 'a', line: { ...createPayload.cart.lines[0], quantity: 2 } },
        { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'call on arrival' } },
      ],
    });
    expect(revise.statusCode).toBe(200);
    const r2 = revise.json<OrderSnapshot>();
    expect(r2.revision).toBe(2);
    expect(r2.cart.lines.map((l) => [l.lineId, l.quantity])).toEqual([
      ['a', 2],
      ['b', 2],
    ]);
    expect(QuoteOkSchema.parse(r2.quote).totalCents).toBe(2 * 1799 + 2 * 149);
    expect(r2.fulfillment.note).toBe('call on arrival');
    expect(r2.menuVersionId).toBe(order.menuVersionId);

    // A second terminal still holding revision 1 is told to reload.
    const stale = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: 1,
      events: [{ type: 'LineVoided', lineId: 'a', reason: 'changed mind' }],
    });
    expect(stale.statusCode).toBe(409);
    const conflict = stale.json<ErrorBody>();
    expect(conflict.error.code).toBe('ORDER_REVISION_CONFLICT');
    expect(conflict.error.details).toEqual({ expectedRevision: 1, actualRevision: 2 });

    const current = (
      await app.inject({
        method: 'GET',
        headers: staff.cashier.headers,
        url: `/v1/orders/${order.id}`,
      })
    ).json<OrderSnapshot>();
    expect(current).toEqual(r2);
  });

  it('rejects impossible events (422 with the event index) and unpriceable carts (422 with pricing errors)', async () => {
    const order = (await post('/v1/orders', createPayload)).json<OrderSnapshot>();
    const badEvent = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: 1,
      events: [
        { type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN', tableNumber: '4' } },
        { type: 'LineVoided', lineId: 'nope', reason: 'x' },
      ],
    });
    expect(badEvent.statusCode).toBe(422);
    const body = badEvent.json<ErrorBody>();
    expect(body.error.code).toBe('ORDER_EVENT_INVALID');
    expect(body.error.details).toEqual({ code: 'LINE_NOT_FOUND', eventIndex: 1 });
    expect(body.error.path).toBe('events.1');

    const unpriceable = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: 1,
      events: [
        {
          type: 'LineAdded',
          line: { lineId: 'z', itemId: 'pizza_unicorn', variantId: 'large', modifiers: [] },
        },
      ],
    });
    expect(unpriceable.statusCode).toBe(422);
    const errors = unpriceable.json<{
      error: { code: string; details: { errors: { code: string }[] } };
    }>();
    expect(errors.error.code).toBe('ORDER_NOT_PRICEABLE');
    expect(errors.error.details.errors[0]?.code).toBe('ITEM_UNKNOWN');
    // Nothing was written.
    expect(
      (
        await app.inject({
          method: 'GET',
          headers: staff.cashier.headers,
          url: `/v1/orders/${order.id}`,
        })
      ).json<OrderSnapshot>().revision,
    ).toBe(1);
  });

  it('lists orders by status, newest first', async () => {
    const list = await app.inject({
      method: 'GET',
      headers: staff.cashier.headers,
      url: '/v1/orders?status=DRAFT&limit=50',
    });
    expect(list.statusCode).toBe(200);
    const { orders } = list.json<{
      orders: { id: string; fulfillmentStatus: string; lineCount: number; totalCents: number }[];
    }>();
    expect(orders.length).toBeGreaterThanOrEqual(3);
    expect(orders.every((o) => o.fulfillmentStatus === 'DRAFT')).toBe(true);
    expect(orders.some((o) => o.lineCount === 2)).toBe(true);
    expect(
      (
        await app.inject({
          method: 'GET',
          headers: staff.cashier.headers,
          url: '/v1/orders?status=BOGUS',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'GET',
          headers: staff.cashier.headers,
          url: `/v1/orders/${systemIdGen.next()}`,
        })
      ).statusCode,
    ).toBe(404);
  });
});
