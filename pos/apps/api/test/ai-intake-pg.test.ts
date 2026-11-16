import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiOrderRequestViewSchema,
  AiOrderResponseSchema,
  QuoteResultSchema,
  type AiOrderForHub,
  type OrderSnapshot,
} from '@cassidys/contracts';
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
import { AI_RELAY_ACTOR } from '../src/orders/ai-create';
import { seedStaff, type StaffFixture } from './helpers/staff';
import { FakeOrderingService, fakeServiceKey } from './ai-intake-fake-service';

/**
 * M7-T13 on a real hub and PostgreSQL: a phone order the agent gave the ordering service is
 * taken by the hub's intake, made as an AI_PHONE draft exactly as the hub's own AI route
 * would make it, and answered PLACED or REFUSED while the caller waits.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('AI phone orders through the ordering service (M7-T13)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let agentKey = '';
  let agentKeyId = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const service = new FakeOrderingService(fakeServiceKey());
  const timings: number[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_intake'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_intake',
        name: 'AI intake',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    const agent = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Phone agent (hub route)',
      scope: 'ai-orders',
      now: clock.now(),
    });
    agentKey = agent.key;
    agentKeyId = agent.row.id;
    const url = await service.start();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_intake',
        AI_ORDER_CREATES_PER_MINUTE: '1000',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
        ONLINE_ORDERING_URL: url,
        ONLINE_ORDERING_KEY: service.key,
        AI_ORDERS_VIA_ORDERING_SERVICE: 'on',
      }),
      db,
      clock,
      outbox: { enabled: false },
      // Web orders are not under test here: their loop stays off.
      online: { loop: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    timings.sort((a, b) => a - b);
    console.info(
      `[M7-T13] order appeared to result sent: ${String(timings.length)} orders, median ${timings[Math.floor(timings.length / 2)]?.toFixed(0) ?? '-'} ms, max ${timings.at(-1)?.toFixed(0) ?? '-'} ms`,
    );
    await app.close();
    await service.close();
    await db.destroy();
    expect(service.violations).toEqual([]);
  });

  const breadsticks = (quantity = 1) => ({
    lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity, modifiers: [] }],
    declinedComplimentary: [],
  });
  /** The hub's own quote of a cart: the ordering service prices with the same package. */
  const quoted = async (cart: AiOrderForHub['cart']): Promise<number> => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers: { 'x-api-key': agentKey },
      payload: { fulfillment: { type: 'PICKUP' }, cart },
    });
    const quote = QuoteResultSchema.parse(res.json());
    if (!quote.ok) throw new Error('test cart cannot be priced');
    return quote.totalCents;
  };
  const phoneOrder = async (
    over: Partial<Omit<AiOrderForHub, 'id' | 'receivedAt'>> & { id?: string } = {},
  ) => {
    const cart = over.cart ?? breadsticks();
    return {
      externalOrderId: `call-${systemIdGen.next().slice(-12)}`,
      caller: { name: 'Dana', phone: '+1 831 555 0100' },
      fulfillment: { type: 'PICKUP' as const },
      cart,
      menuVersionId: systemIdGen.next(),
      quotedTotalCents: over.quotedTotalCents ?? (await quoted(cart)),
      ...over,
    };
  };
  const get = async (url: string) =>
    app.inject({ method: 'GET', url, headers: staff.owner.headers });
  const order = async (id: string) => (await get(`/v1/orders/${id}`)).json<OrderSnapshot>();
  const waitingIds = async () =>
    (await get('/v1/orders?status=DRAFT&channel=AI_PHONE&limit=500'))
      .json<{ orders: { id: string }[] }>()
      .orders.map((o) => o.id);
  const ordersWithId = async (id: string) =>
    (await db.selectFrom('orders').select('id').where('id', '=', id).execute()).length;
  const timed = (entry: { appearedAt: number; resultAt?: number }) => {
    if (entry.resultAt !== undefined) timings.push(entry.resultAt - entry.appearedAt);
  };
  const errorOf = (body: unknown) =>
    (body as { error: { code: string; message: string; details?: unknown } }).error;

  it('places a phone order as an AI_PHONE draft that waits for staff, with the caller card and customer match', async () => {
    const customer = await app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { ...staff.owner.headers, 'idempotency-key': 'm7t13-customer-dana' },
      payload: {
        id: systemIdGen.next(),
        details: {
          name: 'Dana Whitfield',
          phones: [{ id: systemIdGen.next(), number: '831-555-0100', primary: true }],
        },
      },
    });
    expect(customer.statusCode, customer.body).toBe(201);

    const input = await phoneOrder();
    const answer = await service.agentCreate(input);
    timed(answer.entry);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    const placed = AiOrderResponseSchema.parse(answer.body);
    expect(placed).toMatchObject({
      orderId: answer.entry.order.id,
      externalOrderId: input.externalOrderId,
      revision: 1,
      status: 'WAITING_FOR_STAFF',
      quote: { ok: true, totalCents: input.quotedTotalCents },
    });
    expect(answer.entry.claims).toBe(1);
    // The ids the service checks (never AI_RESULT_MISMATCH): the relay's id and the agent's.
    expect(answer.entry.results).toHaveLength(1);
    expect(answer.entry.results[0]).toMatchObject({
      outcome: 'PLACED',
      order: { orderId: answer.entry.order.id, externalOrderId: input.externalOrderId },
    });

    // Staff see it where they see every AI order: the banner/tab list and the caller card.
    expect(await waitingIds()).toContain(placed.orderId);
    const stored = await order(placed.orderId);
    expect(stored).toMatchObject({
      channel: 'AI_PHONE',
      fulfillmentStatus: 'DRAFT',
      createdBy: AI_RELAY_ACTOR,
      customer: { name: 'Dana Whitfield' },
    });
    expect(stored.fulfillment.note).toBe('AI phone order for Dana');
    const card = await get(`/v1/orders/${placed.orderId}/ai-request`);
    expect(card.statusCode).toBe(200);
    expect(AiOrderRequestViewSchema.parse(card.json())).toEqual({
      externalOrderId: input.externalOrderId,
      callerName: 'Dana',
      callerPhone: '+18315550100',
      quotedTotalCents: input.quotedTotalCents,
      customerMatch: { status: 'ATTACHED', names: ['Dana Whitfield'] },
    });
    // Kept like a web order's contact: no integration key, the agent's id beside it.
    expect(
      await db
        .selectFrom('ai_order_requests')
        .select(['key_id', 'external_order_id', 'quoted_total_cents'])
        .where('order_id', '=', placed.orderId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      key_id: null,
      external_order_id: input.externalOrderId,
      quoted_total_cents: input.quotedTotalCents,
    });
    // Never reached the kitchen.
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', placed.orderId)
        .execute(),
    ).toEqual([]);

    // The same call through the hub's own route gives staff the same card (but the key's id).
    const direct = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': agentKey, 'idempotency-key': 'm7t13-direct' },
      payload: {
        externalOrderId: 'm7t13-direct',
        caller: input.caller,
        fulfillment: input.fulfillment,
        cart: input.cart,
      },
    });
    expect(direct.statusCode).toBe(201);
    const directId = AiOrderResponseSchema.parse(direct.json()).orderId;
    const directCard = AiOrderRequestViewSchema.parse(
      (await get(`/v1/orders/${directId}/ai-request`)).json(),
    );
    const {
      quotedTotalCents: _q,
      externalOrderId: _e,
      ...relayCard
    } = AiOrderRequestViewSchema.parse(card.json());
    const { externalOrderId: _d, ...hubCard } = directCard;
    expect(relayCard).toEqual(hubCard);
    const directOrder = await order(directId);
    expect(directOrder.createdBy).toEqual({
      deviceId: `integration:${agentKeyId}`,
      employeeId: null,
    });
    expect({ ...directOrder.quote, menuVersionId: null }).toEqual({
      ...stored.quote,
      menuVersionId: null,
    });
  });

  it('refuses with PRICE_CHANGED, takes the draft back, and staff never see it waiting', async () => {
    const input = await phoneOrder();
    const hub = input.quotedTotalCents;
    const answer = await service.agentCreate({ ...input, quotedTotalCents: hub - 100 });
    timed(answer.entry);
    expect(answer.status).toBe(422);
    const error = errorOf(answer.body);
    expect(error.code).toBe('PRICE_CHANGED');
    const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
    expect(error.message).toContain(dollars(hub));
    expect(error.message).toContain(dollars(hub - 100));
    const id = answer.entry.order.id;
    expect(await waitingIds()).not.toContain(id);
    const stored = await order(id);
    expect(stored.fulfillmentStatus).toBe('CANCELLED');
    const events = (await app.orders?.events(id)) ?? [];
    const cancel = events.findLast((e) => e.event.type === 'OrderCancelled');
    expect(cancel?.deviceId).toBe(AI_RELAY_ACTOR.deviceId);
    expect(JSON.stringify(cancel?.event)).toContain(
      `the shop's total ${dollars(hub)} is not the ${dollars(hub - 100)} the caller was read`,
    );
  });

  it('answers each refusal with its code, nothing made', async () => {
    const refusedWith = async (input: Awaited<ReturnType<typeof phoneOrder>>) => {
      const answer = await service.agentCreate(input);
      timed(answer.entry);
      expect(await ordersWithId(answer.entry.order.id)).toBe(0);
      return { status: answer.status, error: errorOf(answer.body) };
    };

    // A cart the hub cannot price: the same details as the hub's own route's 422.
    const unknownCart = {
      lines: [{ itemId: 'bread_sticks', variantId: 'regular', quantity: 1, modifiers: [] }],
      declinedComplimentary: [],
    };
    const notPriceable = await refusedWith(
      await phoneOrder({ cart: unknownCart, quotedTotalCents: 799 }),
    );
    const route = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': agentKey, 'idempotency-key': 'm7t13-unknown' },
      payload: {
        externalOrderId: 'm7t13-unknown',
        caller: { name: 'Dana' },
        fulfillment: { type: 'PICKUP' },
        cart: unknownCart,
      },
    });
    expect(route.statusCode).toBe(422);
    expect(notPriceable).toEqual({
      status: 422,
      error: {
        code: 'ORDER_NOT_PRICEABLE',
        message: errorOf(route.json()).message,
        details: errorOf(route.json()).details,
      },
    });

    // Too large (Q-46): refused before any price is compared.
    const large = await refusedWith(
      await phoneOrder({ cart: breadsticks(31), quotedTotalCents: 99_99 }),
    );
    expect([large.status, large.error.code]).toEqual([422, 'AI_ORDER_TOO_LARGE']);
    expect(large.error.details).toMatchObject({ items: 31 });

    const delivery = await refusedWith(
      await phoneOrder({ fulfillment: { type: 'DELIVERY' }, quotedTotalCents: 799 }),
    );
    expect([delivery.status, delivery.error.code]).toEqual([422, 'AI_FULFILLMENT_NOT_SUPPORTED']);

    const longNote = await refusedWith(
      await phoneOrder({ fulfillment: { type: 'PICKUP', note: 'n'.repeat(480) } }),
    );
    expect([longNote.status, longNote.error.code]).toEqual([400, 'AI_NOTE_TOO_LONG']);

    // An id the hub already uses for another order (a counter order): never answered as ours.
    const counterId = systemIdGen.next();
    const counter = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { ...staff.cashier.headers, 'idempotency-key': `m7t13-counter-${counterId}` },
      payload: {
        id: counterId,
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1 }] },
      },
    });
    expect(counter.statusCode, counter.body).toBe(201);
    const taken = await service.agentCreate(await phoneOrder({ id: counterId }));
    // HUB_CANNOT_TAKE_IT reaches the agent as 503 AI_STORE_OFFLINE with the hub's words.
    expect([taken.status, errorOf(taken.body).code]).toEqual([503, 'AI_STORE_OFFLINE']);
    expect(taken.entry.results[0]).toMatchObject({
      outcome: 'REFUSED',
      code: 'HUB_CANNOT_TAKE_IT',
    });
    expect(errorOf(taken.body).message).toMatch(/^Sorry, the shop can't take this order/);
    expect(errorOf(taken.body).message).not.toMatch(/ORDER_EXISTS|error|exception/i);
    expect((await order(counterId)).channel).toBe('COUNTER');
  });

  it('answers STORE_CLOSED and ITEM_UNAVAILABLE with the reason for the caller', async () => {
    const menus = new MenuStore(db, clock, systemIdGen);
    const input = await phoneOrder();
    const closed = placeholderMenuInput(location);
    closed.hours = { ...closed.hours, WED: [] };
    await menus.saveDraft(location, closed, { updatedBy: null });
    await menus.publish(location);
    try {
      const shut = await service.agentCreate(input);
      expect([shut.status, errorOf(shut.body).code]).toEqual([422, 'STORE_CLOSED']);
      expect(errorOf(shut.body).message).toBe(
        "We're closed right now. We open tomorrow at 11:00 AM.",
      );
      expect(await ordersWithId(shut.entry.order.id)).toBe(0);
    } finally {
      await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
      await menus.publish(location);
    }

    const tap = (available: boolean) =>
      app.inject({
        method: 'POST',
        url: '/v1/menu/items/breadsticks/availability',
        headers: {
          ...staff.manager.headers,
          'idempotency-key': `m7t13-86-${String(available)}-${systemIdGen.next()}`,
        },
        payload: { available },
      });
    expect((await tap(false)).statusCode).toBe(200);
    try {
      const out = await service.agentCreate(
        await phoneOrder({ quotedTotalCents: input.quotedTotalCents }),
      );
      expect([out.status, errorOf(out.body).code], JSON.stringify(out.body)).toEqual([
        422,
        'ITEM_UNAVAILABLE',
      ]);
      expect(await ordersWithId(out.entry.order.id)).toBe(0);
    } finally {
      expect((await tap(true)).statusCode).toBe(200);
    }
  });

  it('creates nothing and answers nothing when a result is already stored at the claim', async () => {
    service.switches.settleOnClaim = true;
    try {
      const answer = await service.agentCreate(await phoneOrder(), 1_500);
      expect(answer.entry.claims).toBe(0);
      expect(await ordersWithId(answer.entry.order.id)).toBe(0);
      expect(answer.entry.results).toEqual([]);
    } finally {
      service.switches.settleOnClaim = false;
    }
  });

  it('stops sending a result the service answers AI_ORDER_SETTLED', async () => {
    service.switches.settleOnResult = true;
    try {
      const answer = await service.agentCreate(await phoneOrder(), 1_500);
      expect(answer.entry.results).toHaveLength(1);
      // Never sent again (a lost reply would be re-sent after 1 s).
      await new Promise((r) => setTimeout(r, 2_500));
      expect(answer.entry.results).toHaveLength(1);
    } finally {
      service.switches.settleOnResult = false;
    }
  });

  it("still delivers a result that comes after the agent's wait", async () => {
    // The claim's reply is lost: the hub claims again after a second, past this short wait.
    service.switches.dropClaimReplies = 1;
    const input = await phoneOrder();
    const answer = await service.agentCreate(input, 300);
    expect([answer.status, errorOf(answer.body).code]).toEqual([504, 'AI_ORDER_UNCONFIRMED']);
    const until = performance.now() + 5_000;
    while (answer.entry.stored === undefined && performance.now() < until)
      await new Promise((r) => setTimeout(r, 50));
    expect(answer.entry.stored).toMatchObject({
      outcome: 'PLACED',
      order: { orderId: answer.entry.order.id, externalOrderId: input.externalOrderId },
    });
    expect(await ordersWithId(answer.entry.order.id)).toBe(1);
  });

  it('creates nothing for an order withdrawn before the claim', async () => {
    service.switches.withdrawOnClaim = true;
    try {
      const answer = await service.agentCreate(await phoneOrder(), 1_500);
      expect(answer.status).toBe(409);
      expect(answer.entry.status).toBe('WITHDRAWN');
      expect(await ordersWithId(answer.entry.order.id)).toBe(0);
      expect(answer.entry.results).toEqual([]);
    } finally {
      service.switches.withdrawOnClaim = false;
    }
  });

  it('claims again when the claim reply is lost, and makes the order once', async () => {
    service.switches.dropClaimReplies = 1;
    const answer = await service.agentCreate(await phoneOrder());
    expect(answer.status).toBe(201);
    expect(answer.entry.claims).toBe(2);
    expect(await ordersWithId(answer.entry.order.id)).toBe(1);
    expect(answer.entry.results).toHaveLength(1);
  });

  it('sends the same result again when its reply is lost', async () => {
    service.switches.dropResultReplies = 1;
    const answer = await service.agentCreate(await phoneOrder());
    expect(answer.status).toBe(201);
    // The agent heard PLACED on the first; the hub, unsure, sends it again.
    const until = performance.now() + 5_000;
    while (answer.entry.results.length < 2 && performance.now() < until)
      await new Promise((r) => setTimeout(r, 50));
    expect(answer.entry.results).toHaveLength(2);
    expect(answer.entry.results[1]).toEqual(answer.entry.results[0]);
    expect(await ordersWithId(answer.entry.order.id)).toBe(1);
  });

  it('keeps answering within the wait while the service is slow', async () => {
    service.switches.slowMs = 300;
    try {
      const answer = await service.agentCreate(await phoneOrder());
      expect(answer.status).toBe(201);
    } finally {
      service.switches.slowMs = 0;
    }
  });

  it('stays quiet while the service is down and takes orders again once it is back', async () => {
    service.switches.down = true;
    await new Promise((r) => setTimeout(r, 1_500));
    service.switches.down = false;
    // The back-off is at most a few seconds this early: the order is still taken in the wait.
    const answer = await service.agentCreate(await phoneOrder());
    expect(answer.status).toBe(201);
  });

  it('measures the time from an order appearing to its result: well under a second', async () => {
    for (let i = 0; i < 5; i++) {
      const answer = await service.agentCreate(await phoneOrder());
      expect(answer.status).toBe(201);
      timed(answer.entry);
      expect((answer.entry.resultAt ?? Infinity) - answer.entry.appearedAt).toBeLessThan(1_000);
    }
  });

  it("answers the agent's own order on the hub route, and 404 for anything else (M7-T13)", async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { 'x-api-key': agentKey, 'idempotency-key': 'm7t13-lookup' },
      payload: {
        externalOrderId: 'm7t13-lookup',
        caller: { name: 'Lee' },
        fulfillment: { type: 'PICKUP' },
        cart: breadsticks(),
      },
    });
    const made = AiOrderResponseSchema.parse(create.json());
    const look = (id: string, key = agentKey) =>
      app.inject({
        method: 'GET',
        url: `/v1/integrations/ai-orders/${id}`,
        headers: { 'x-api-key': key },
      });
    const first = await look(made.orderId);
    expect(first.statusCode).toBe(200);
    expect(AiOrderResponseSchema.parse(first.json())).toEqual(made);
    // Cancelled by staff: the agent's dashboard sees it as it stands now.
    const cancel = await app.inject({
      method: 'POST',
      url: `/v1/orders/${made.orderId}/cancel`,
      headers: { ...staff.manager.headers, 'idempotency-key': 'm7t13-lookup-cancel' },
      payload: { expectedRevision: 1, reason: 'Caller called back' },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect(AiOrderResponseSchema.parse((await look(made.orderId)).json())).toMatchObject({
      status: 'CANCELLED',
      revision: 2,
    });
    // Another key's order, a relayed order and a missing one: not found.
    const other = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Second agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    expect((await look(made.orderId, other.key)).statusCode).toBe(404);
    const relayed = await service.agentCreate(await phoneOrder());
    expect((await look(relayed.entry.order.id)).statusCode).toBe(404);
    expect((await look(systemIdGen.next())).statusCode).toBe(404);
    expect((await look('not-a-uuid')).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: `/v1/integrations/ai-orders/${made.orderId}` }))
        .statusCode,
    ).toBe(401);
  });
});
