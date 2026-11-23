import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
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

/**
 * Risk R-13 (playbook CH-18; owner policy Q-46): a runaway or misled phone agent cannot
 * flood the hub, and an order bigger than the agent may take goes to staff. Small limits
 * here so the edges are cheap to reach: 3 orders and 5 quotes a minute, 2 items, $20.
 * Breadsticks are $5.99 on the placeholder menu.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('AI phone order limits (R-13)', () => {
  let db: Db, app: FastifyInstance;
  let sizeKey = '';
  let paceKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_limits'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_limits',
        name: 'AI limits',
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
    const make = async (name: string) =>
      (
        await keys.create({
          id: systemIdGen.next(),
          locationId: location,
          name,
          scope: 'ai-orders',
          now: clock.now(),
        })
      ).key;
    sizeKey = await make('Agent A');
    paceKey = await make('Agent B');
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_limits',
        AI_ORDER_CREATES_PER_MINUTE: '3',
        AI_ORDER_QUOTES_PER_MINUTE: '5',
        AI_ORDER_MAX_ITEMS: '2',
        AI_ORDER_MAX_TOTAL_CENTS: '2000',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const cart = (quantity: number, itemId = 'breadsticks', variantId = 'regular') => ({
    lines: [{ itemId, variantId, quantity }],
  });
  const order = (externalOrderId: string, quantity: number) => ({
    externalOrderId,
    caller: { name: 'Dana' },
    fulfillment: { type: 'PICKUP' },
    cart: cart(quantity),
  });
  const create = (key: string, id: string, quantity = 1) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': key, 'idempotency-key': id },
      payload: order(id, quantity),
    });
  const quote = (key: string, quantity = 1, itemId = 'breadsticks', variantId = 'regular') =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': key },
      payload: { fulfillment: { type: 'PICKUP' }, cart: cart(quantity, itemId, variantId) },
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  it('sends an order bigger than the agent may take to staff, by items or by money', async () => {
    expect((await quote(sizeKey, 2)).statusCode).toBe(200); // 2 × 5.99
    // Two items, but two large pizzas (2 × 15.99) are over $20: refused by money alone.
    const tooDear = await quote(sizeKey, 2, 'pizza_cheese', 'large');
    expect([tooDear.statusCode, code(tooDear)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    expect(tooDear.json<{ error: { message: string } }>().error.message).toMatch(
      /transfer the caller to staff/,
    );
    // Three breadsticks (17.97) are under $20 but over 2 items: refused by items alone.
    const threeSticks = await quote(sizeKey, 3);
    expect([threeSticks.statusCode, code(threeSticks)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    // The item limit needs no price: a cart the hub cannot price is still held to it.
    const unpriced = await quote(sizeKey, 3, 'no_such_item');
    expect([unpriced.statusCode, code(unpriced)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    const tooMany = await create(sizeKey, 'big-1', 3);
    expect([tooMany.statusCode, code(tooMany)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    // Nothing was stored: the agent may send a smaller order under the same call id.
    const smaller = await create(sizeKey, 'big-1', 2);
    expect(smaller.statusCode, smaller.body).toBe(201);
  });

  it('paces each agent key, says when to try again, and still replays a retry', async () => {
    for (const id of ['p-1', 'p-2', 'p-3'])
      expect((await create(paceKey, id)).statusCode).toBe(201);
    const fourth = await create(paceKey, 'p-4');
    expect([fourth.statusCode, code(fourth)]).toEqual([429, 'AI_RATE_LIMITED']);
    expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(0);
    // A retry of an order already made is answered from its record, never limited.
    const replay = await create(paceKey, 'p-1');
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    // Another agent is not slowed by this one.
    expect((await create(sizeKey, 'other-1')).statusCode).toBe(201);
    // A minute later the agent may go on.
    clock.advance(61_000);
    expect((await create(paceKey, 'p-4')).statusCode).toBe(201);
  });

  // Audit 2026-11-19, A6-01 (playbook CH-18): the limits used to be checked when an order
  // was made and never when it was changed, so a small order could be grown past them.
  it('refuses a change that grows an order past what the agent may take, and paces changes', async () => {
    clock.advance(61_000);
    const made = await create(sizeKey, 'grow-1', 1);
    expect(made.statusCode, made.body).toBe(201);
    const { orderId, revision } = made.json<{ orderId: string; revision: number }>();
    const revise = (quantity: number, expectedRevision: number, key: string) =>
      app.inject({
        method: 'POST',
        url: `/v1/integrations/ai-orders/${orderId}/revise`,
        headers: { 'x-api-key': sizeKey, 'idempotency-key': key },
        payload: { expectedRevision, fulfillment: { type: 'PICKUP' }, cart: cart(quantity) },
      });
    const grown = await revise(3, revision, 'grow-1-a');
    expect([grown.statusCode, code(grown)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    expect((await app.orders?.get(orderId))?.cart.lines.map((l) => l.quantity)).toEqual([1]);
    // Nothing was stored for that key: a change within the limits goes through under it.
    const fine = await revise(2, revision, 'grow-1-a');
    expect(fine.statusCode, fine.body).toBe(200);
    // Three tries to write this minute (the order, the refused change, the change): the
    // limit here is three, and a refused try counts, so an agent cannot hammer the hub.
    const next = fine.json<{ revision: number }>().revision;
    const paced = await revise(1, next, 'grow-1-b');
    expect([paced.statusCode, code(paced)]).toEqual([429, 'AI_RATE_LIMITED']);
    expect(Number(paced.headers['retry-after'])).toBeGreaterThan(0);
  });

  // Merge of 2026-11-23: making the order moved to `createAiOrder`, which both doors use (the
  // hub's own route and the relay intake). The item limit is answered there before any price.
  it('holds a new order the hub cannot price to the item limit too', async () => {
    clock.advance(61_000);
    const unpriced = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': sizeKey, 'idempotency-key': 'big-unpriced' },
      payload: { ...order('big-unpriced', 3), cart: cart(3, 'no_such_item') },
    });
    expect([unpriced.statusCode, code(unpriced)]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
  });

  it('paces quotes too', async () => {
    clock.advance(61_000);
    for (let i = 0; i < 5; i++) expect((await quote(paceKey)).statusCode).toBe(200);
    const sixth = await quote(paceKey);
    expect([sixth.statusCode, code(sixth)]).toEqual([429, 'AI_RATE_LIMITED']);
  });
});
