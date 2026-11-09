import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AiOrderResponseSchema, type OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  IntegrationKeyStore,
  MenuStore,
  resetAndMigrate,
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

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('AI phone order routes (M7-T03b)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  let agentKeyId = '';
  let webKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_orders'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_orders',
        name: 'AI orders',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    const keys = new IntegrationKeyStore(db);
    const agent = await keys.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Phone agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    agentKey = agent.key;
    agentKeyId = agent.row.id;
    webKey = (
      await keys.create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Web shop',
        scope: 'web-orders',
        now: clock.now(),
      })
    ).key;
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'ai_orders' }),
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

  const order = (externalOrderId: string, quantity = 1) => ({
    externalOrderId,
    caller: { name: 'Dana', phone: '+1 831 555 0100' },
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity }] },
  });
  const create = (body: unknown, idempotencyKey: string, key = agentKey) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': key, 'idempotency-key': idempotencyKey },
      payload: body as Record<string, unknown>,
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  it('creates a hub-priced AI order that waits for staff, and a retry answers the same order', async () => {
    const first = await create(order('call-1001'), 'call-1001');
    expect(first.statusCode).toBe(201);
    const created = AiOrderResponseSchema.parse(first.json());
    expect(created).toMatchObject({
      externalOrderId: 'call-1001',
      revision: 1,
      status: 'WAITING_FOR_STAFF',
      quote: { ok: true },
    });
    const retry = await create(order('call-1001'), 'call-1001');
    expect(retry.statusCode).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(AiOrderResponseSchema.parse(retry.json()).orderId).toBe(created.orderId);

    // The hub's order: an AI_PHONE draft, made by the integration, not a person.
    const stored = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${created.orderId}`,
        headers: staff.owner.headers,
      })
    ).json<OrderSnapshot>();
    expect(stored).toMatchObject({
      channel: 'AI_PHONE',
      fulfillmentStatus: 'DRAFT',
      createdBy: { deviceId: `integration:${agentKeyId}`, employeeId: null },
    });
    expect(stored.fulfillment.note).toContain('Dana');
    // The phone never reaches tickets: it lives with the AI request, not in the note.
    expect(stored.fulfillment.note).toBe('AI phone order for Dana');
    const request = await db
      .selectFrom('ai_order_requests')
      .selectAll()
      .where('order_id', '=', created.orderId)
      .executeTakeFirstOrThrow();
    expect(request).toMatchObject({
      key_id: agentKeyId,
      external_order_id: 'call-1001',
      caller_name: 'Dana',
      caller_phone: '+1 831 555 0100',
    });
    // Nothing reached the kitchen: no production ticket for a waiting AI order.
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', created.orderId)
        .execute(),
    ).toEqual([]);
  });

  it('keeps two agents apart even when they use the same call id', async () => {
    const other = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Second agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    const mine = AiOrderResponseSchema.parse(
      (await create(order('call-2000'), 'call-2000')).json(),
    );
    const theirs = await create(order('call-2000'), 'call-2000', other.key);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
    expect(AiOrderResponseSchema.parse(theirs.json()).orderId).not.toBe(mine.orderId);
  });

  it('refuses a changed order under the same id and a key that does not match the id', async () => {
    await create(order('call-1002'), 'call-1002');
    const changed = await create(order('call-1002', 3), 'call-1002');
    expect(changed.statusCode).toBe(422);
    const mismatch = await create(order('call-1003'), 'call-other');
    expect([mismatch.statusCode, code(mismatch)]).toEqual([400, 'AI_ORDER_ID_MISMATCH']);
  });

  it('never accepts prices from the agent', async () => {
    const priced = {
      ...order('call-1004'),
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, priceCents: 1 }],
      },
    };
    const withTotal = { ...order('call-1005'), totalCents: 1 };
    for (const [body, id] of [
      [priced, 'call-1004'],
      [withTotal, 'call-1005'],
    ] as const) {
      const res = await create(body, id);
      expect(res.statusCode).toBe(400);
    }
  });

  it('quotes without storing anything, with suggestions for an unknown item', async () => {
    const before = await db.selectFrom('orders').select('id').execute();
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: {
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [{ itemId: 'breadstick', variantId: 'regular', quantity: 1 }] },
      },
    });
    expect(quote.statusCode).toBe(200);
    const result = quote.json<{ ok: boolean; errors?: { suggestions?: string[] }[] }>();
    expect(result.ok).toBe(false);
    expect(result.errors?.[0]?.suggestions).toContain('breadsticks');
    expect(await db.selectFrom('orders').select('id').execute()).toHaveLength(before.length);
  });

  it('never takes discounts, coupons, cart totals, empty carts, delivery or an overlong note', async () => {
    const base = order('call-3000');
    const refused = [
      {
        ...base,
        cart: {
          ...base.cart,
          manualDiscount: { kind: 'PERCENT', bps: 10_000, reason: 'manager ok' },
        },
      },
      { ...base, cart: { ...base.cart, couponCodes: ['SAVE5'] } },
      { ...base, cart: { ...base.cart, totalCents: 0 } },
      { ...base, cart: { lines: [] } },
    ];
    for (const [i, body] of refused.entries()) {
      const id = `call-30${String(i)}`;
      const res = await create({ ...body, externalOrderId: id }, id);
      // Refused by the body schema, not by some other 400 (an id mismatch, say).
      expect([res.statusCode, code(res)]).toEqual([400, 'VALIDATION_FAILED']);
    }
    const delivery = await create(
      { ...base, externalOrderId: 'call-3010', fulfillment: { type: 'DELIVERY' } },
      'call-3010',
    );
    expect([delivery.statusCode, code(delivery)]).toEqual([422, 'AI_FULFILLMENT_NOT_SUPPORTED']);
    const long = await create(
      {
        ...base,
        externalOrderId: 'call-3011',
        fulfillment: { type: 'PICKUP', note: `peanut allergy ${'x'.repeat(470)}` },
      },
      'call-3011',
    );
    expect([long.statusCode, code(long)]).toEqual([400, 'AI_NOTE_TOO_LONG']);
    const discountQuote = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: { fulfillment: { type: 'PICKUP' }, cart: refused[0]?.cart },
    });
    expect(discountQuote.statusCode).toBe(400);
  });

  it('after the retry window, answers the same call id with the order as it stands, never a second one', async () => {
    const first = AiOrderResponseSchema.parse(
      (await create(order('call-4000'), 'call-4000')).json(),
    );
    // The idempotency record expires (24 h); the deterministic order id still guards.
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const late = await create(order('call-4000'), 'call-4000');
    expect(late.statusCode).toBe(200);
    expect(AiOrderResponseSchema.parse(late.json())).toMatchObject({
      orderId: first.orderId,
      status: 'WAITING_FOR_STAFF',
    });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const changed = await create(order('call-4000', 2), 'call-4000');
    expect([changed.statusCode, code(changed)]).toEqual([409, 'AI_ORDER_CHANGED']);
    // A crash before the request was recorded: only the same order is accepted.
    await db.deleteFrom('ai_order_requests').where('order_id', '=', first.orderId).execute();
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const changedAfterCrash = await create(order('call-4000', 2), 'call-4000');
    expect([changedAfterCrash.statusCode, code(changedAfterCrash)]).toEqual([
      409,
      'AI_ORDER_CHANGED',
    ]);
    await db.deleteFrom('idempotency_keys').where('key', '=', 'call-4000').execute();
    const sameAfterCrash = await create(order('call-4000'), 'call-4000');
    expect(sameAfterCrash.statusCode).toBe(200);
    expect(
      await db.selectFrom('orders').select('id').where('id', '=', first.orderId).execute(),
    ).toHaveLength(1);
  });

  it('needs an ai-orders key', async () => {
    const web = await create(order('call-1006'), 'call-1006', webKey);
    expect([web.statusCode, code(web)]).toEqual([403, 'INTEGRATION_SCOPE_DENIED']);
    const staffOnly = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { ...staff.owner.headers, 'idempotency-key': 'call-1007' },
      payload: order('call-1007'),
    });
    expect(staffOnly.statusCode).toBe(401);
  });
});
