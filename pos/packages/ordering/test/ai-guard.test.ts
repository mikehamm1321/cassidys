import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiRelayPullSchema,
  AiStoreStatusSchema,
  PricingContextSchema,
  type AiOrderForHub,
  type AiRelayResult,
} from '@cassidys/contracts';
import { price } from '@cassidys/pricing';
import { cassidysMenu, fakeClock } from '@cassidys/testing';
import {
  AI_KEY_FAILURES_PER_MINUTE,
  AI_MAX_HELD_PULLS,
  aiRelayOrderId,
  buildOrderingApp,
  memoryAiRelayStore,
  memoryOrderingStore,
  sweepOrders,
  type AiRelayStore,
  type OrderingAppOptions,
  type StoredAiOrder,
} from '../src/index';

/**
 * M7-T13 (ADR-0018): what keeps the AI relay safe on the internet. Its own agent key (never
 * the hub's), a limit on failed key checks per address (the right key always passes), the hub's
 * limits per key, a cap on orders waiting, phone orders paused with the hub, logs without
 * the caller or the cart, the caller forgotten after the order closes, and held hub requests
 * that never pile up.
 */
const HUB_KEY = ['hub-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const AGENT_KEY = ['agent-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const agent = { 'x-api-key': AGENT_KEY };
const hub = { authorization: `Bearer ${HUB_KEY}` };
const LOCATION = '01a1e215-2f77-74e7-938b-a2f205b29536';
const VERSION_ID = '01a1e215-2fd4-7391-a897-5d3bbc6d7a90';
const TIME_ZONE = 'America/Los_Angeles';
const NOW = '2026-11-16T02:01:19.645Z';
const WAIT_MS = 300;
const CALLER = { name: 'Dana Quintero', phone: '+1 831 555 0177' };
const NOTE = 'gate code 4417, nut allergy';
/**
 * The note's gate code as a value of its own: not next to a letter, a digit, a dot or a hyphen.
 * The log test used `not.toContain('4417')`, and on GitHub (2026-11-24) a request's timing read
 * "responseTime":3.924417000000176: the same digits by chance, in a number that is no secret.
 * An id or a timestamp can hold them too. A logged note would have the code standing alone.
 */
const GATE_CODE_ALONE = /(?<![0-9A-Za-z.-])4417(?![0-9A-Za-z-])/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the AI relay`s guards (M7-T13)', () => {
  let app: FastifyInstance;
  let aiStore: AiRelayStore;
  let logs: string[] = [];
  const clock = fakeClock(NOW);
  const document = cassidysMenu(LOCATION);
  const cart = {
    lines: [
      { itemId: 'pizza_cheese', variantId: 'large', modifiers: [{ modifierId: 'pepperoni' }] },
    ],
  };
  const body = (id: string, over: Record<string, unknown> = {}) => ({
    externalOrderId: id,
    caller: CALLER,
    fulfillment: { type: 'PICKUP', note: NOTE },
    cart,
    ...over,
  });
  const create = (payload: object, key: string, ip = '203.0.113.7') =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { ...agent, 'idempotency-key': key },
      remoteAddress: ip,
      payload,
    });
  const quote = (ip = '203.0.113.7', headers: Record<string, string> = agent) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders/quote',
      headers,
      remoteAddress: ip,
      payload: { fulfillment: { type: 'PICKUP' }, cart },
    });
  const status = async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/integrations/ai-orders/status',
      headers: agent,
    });
    expect(res.statusCode).toBe(200);
    return AiStoreStatusSchema.parse(res.json());
  };
  const pull = async (hold = 0) =>
    AiRelayPullSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/hub/ai-orders?hold=${String(hold)}`,
          headers: hub,
        })
      ).json(),
    ).orders;
  const next = async () => {
    for (let i = 0; i < 50; i++) {
      const [order] = await pull(1);
      if (order !== undefined) return order;
    }
    throw new Error('no phone order arrived');
  };
  const placedResult = (o: AiOrderForHub): AiRelayResult => {
    const q = price(
      { ...o.cart, couponCodes: [] },
      document,
      PricingContextSchema.parse({
        locationId: LOCATION,
        at: clock.nowIso(),
        channel: 'AI_PHONE',
        fulfillmentType: 'PICKUP',
        timeZone: TIME_ZONE,
      }),
    );
    if (!q.ok) throw new Error('must price');
    return {
      outcome: 'PLACED',
      order: {
        orderId: o.id,
        externalOrderId: o.externalOrderId,
        revision: 1,
        status: 'WAITING_FOR_STAFF',
        menuVersionId: o.menuVersionId,
        quote: { ...q, menuVersionId: o.menuVersionId },
      },
    };
  };
  const hubPlaces = async () => {
    const o = await next();
    await app.inject({ method: 'POST', url: `/v1/hub/ai-orders/${o.id}/claim`, headers: hub });
    await app.inject({
      method: 'POST',
      url: `/v1/hub/ai-orders/${o.id}/result`,
      headers: hub,
      payload: placedResult(o),
    });
    return o;
  };
  const code = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string } }).error.code;

  const build = (over: Partial<OrderingAppOptions> = {}, agentKey: string | null = AGENT_KEY) => {
    aiStore = memoryAiRelayStore();
    logs = [];
    app = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      hubKey: HUB_KEY,
      ...(agentKey === null ? {} : { agentKey }),
      aiStore,
      aiSettings: { createWaitMs: WAIT_MS },
      logger: { level: 'info', stream: { write: (line: string) => logs.push(line) } },
      ...over,
    });
  };
  const publish = async () => {
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: VERSION_ID,
        version: 1,
        publishedAt: '2026-11-16T02:00:01.748Z',
        storeName: "Cassidy's Pizza",
        phone: null,
        timeZone: TIME_ZONE,
        document,
      },
    });
  };
  const heartbeat = (accepting = true) =>
    app.inject({ method: 'POST', url: '/v1/hub/heartbeat', headers: hub, payload: { accepting } });
  beforeEach(async () => {
    clock.set(NOW);
    build();
    await publish();
    await heartbeat();
  });
  afterEach(async () => {
    await app.close();
  });

  describe('keys', () => {
    it('asks for the agent key on every agent route, with the hub`s codes', async () => {
      const routes = [
        ['GET', '/v1/integrations/ai/menu-schema'],
        ['GET', '/v1/integrations/ai-orders/status'],
        ['POST', '/v1/integrations/ai-orders/quote'],
        ['POST', '/v1/integrations/ai-orders'],
        ['POST', `/v1/integrations/ai-orders/${VERSION_ID}/revise`],
      ] as const;
      for (const [method, url] of routes) {
        const none = await app.inject({ method, url, remoteAddress: '198.51.100.1' });
        expect(none.statusCode).toBe(401);
        expect(none.json()).toMatchObject({
          error: {
            code: 'INTEGRATION_KEY_REQUIRED',
            message: 'Send the integration key as X-Api-Key',
            retryable: false,
          },
        });
        // The hub's key is not the agent's.
        const hubs = await app.inject({
          method,
          url,
          headers: { 'x-api-key': HUB_KEY },
          remoteAddress: '198.51.100.2',
        });
        expect(hubs.statusCode).toBe(401);
        expect(hubs.json()).toMatchObject({
          error: {
            code: 'INTEGRATION_KEY_INVALID',
            message: 'This integration key is not valid here',
          },
        });
      }
    });

    it('never lets the agent key act as the hub', async () => {
      for (const headers of [{ authorization: `Bearer ${AGENT_KEY}` }, agent])
        for (const [method, url] of [
          ['GET', '/v1/hub/ai-orders'],
          ['POST', `/v1/hub/ai-orders/${VERSION_ID}/claim`],
          ['POST', `/v1/hub/ai-orders/${VERSION_ID}/result`],
          ['PUT', '/v1/hub/menu'],
        ] as const) {
          const res = await app.inject({ method, url, headers, payload: {} });
          expect(res.statusCode).toBe(401);
          expect(code(res)).toBe('UNAUTHENTICATED');
        }
    });

    it('refuses more wrong keys from an address after too many, and never the right key', async () => {
      const ip = '192.0.2.50';
      for (let i = 0; i < AI_KEY_FAILURES_PER_MINUTE; i++)
        expect(
          (await quote(ip, { 'x-api-key': i % 2 === 0 ? `${AGENT_KEY}x` : '' })).statusCode,
        ).toBe(401);
      const blocked = await quote(ip, { 'x-api-key': 'wrong' });
      expect(blocked.statusCode).toBe(429);
      expect(code(blocked)).toBe('TOO_MANY_REQUESTS');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect((await quote(ip, { 'x-api-key': '' })).statusCode).toBe(429);
      // Review 2026-11-16: the agent itself is never locked out by failures from its address
      // (shared outbound addresses, or every client behind one proxy).
      expect((await quote(ip)).statusCode).toBe(200);
      // Another address is not held up; the same /64 is.
      expect((await quote('192.0.2.51', { 'x-api-key': 'wrong' })).statusCode).toBe(401);
      const v6 = '2001:db8:1:2::';
      for (let i = 0; i < AI_KEY_FAILURES_PER_MINUTE; i++)
        await quote(`${v6}${String(i + 1)}`, { 'x-api-key': 'wrong' });
      expect((await quote(`${v6}ff`, { 'x-api-key': 'wrong' })).statusCode).toBe(429);
      expect((await quote(`${v6}ff`)).statusCode).toBe(200);
      clock.advance(61_000);
      await heartbeat();
      expect((await quote(ip, { 'x-api-key': 'wrong' })).statusCode).toBe(401);
    });

    it('has no agent routes without an agent key, and refuses a weak or shared one', async () => {
      await app.close();
      build({}, null);
      await publish();
      await heartbeat();
      for (const [method, url] of [
        ['GET', '/v1/integrations/ai/menu-schema'],
        ['GET', '/v1/integrations/ai-orders/status'],
        ['POST', '/v1/integrations/ai-orders/quote'],
        ['POST', '/v1/integrations/ai-orders'],
      ] as const) {
        const res = await app.inject({ method, url, headers: agent });
        expect(res.statusCode).toBe(404);
        expect(code(res)).toBe('NOT_FOUND');
      }
      // The hub's side still answers (no phone order ever arrives).
      expect(await pull()).toEqual([]);
      const base = { store: memoryOrderingStore(), clock, hubKey: HUB_KEY };
      expect(() => buildOrderingApp({ ...base, agentKey: HUB_KEY })).toThrow(/differ/);
      expect(() => buildOrderingApp({ ...base, agentKey: 'short-agent-key' })).toThrow(/32/);
    });

    it('refuses revise, cancel and transcripts plainly: not built here', async () => {
      for (const action of ['revise', 'cancel', 'transcript']) {
        const res = await app.inject({
          method: 'POST',
          url: `/v1/integrations/ai-orders/${VERSION_ID}/${action}`,
          headers: { ...agent, 'idempotency-key': 'k-1' },
          payload: {},
        });
        expect(res.statusCode).toBe(501);
        expect(res.json()).toMatchObject({
          error: { code: 'AI_NOT_AVAILABLE_HERE', retryable: false },
        });
      }
      const wrongMethod = await app.inject({
        method: 'GET',
        url: '/v1/integrations/ai-orders',
        headers: agent,
      });
      expect(wrongMethod.statusCode).toBe(405);
      expect(wrongMethod.headers.allow).toBe('POST');
    });
  });

  describe('when the shop cannot take phone orders', () => {
    const notReady = {
      status: 'NOT_READY',
      acceptingOrders: false,
      retryAfterSeconds: 60,
      message: "We can't take phone orders right now. Please call back in a few minutes.",
    };
    it('pauses with the hub silent: status NOT_READY, quote and create 503 AI_STORE_OFFLINE', async () => {
      clock.advance(61_000);
      expect(await status()).toEqual({ now: clock.nowIso(), timeZone: TIME_ZONE, ...notReady });
      const q = await quote();
      expect(q.statusCode).toBe(503);
      expect(q.json()).toMatchObject({ error: { code: 'AI_STORE_OFFLINE', retryable: true } });
      const c = await create(body('silent-1'), 'silent-1');
      expect(c.statusCode).toBe(503);
      expect(code(c)).toBe('AI_STORE_OFFLINE');
      expect(await aiStore.receivedAiOrders(new Date(0), 10)).toEqual([]);
      // The menu is still there for the agent to read.
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/integrations/ai/menu-schema',
            headers: agent,
          })
        ).statusCode,
      ).toBe(200);
    });

    it('pauses when the hub says it is not accepting', async () => {
      await heartbeat(false);
      expect(await status()).toMatchObject(notReady);
      expect(code(await quote())).toBe('AI_STORE_OFFLINE');
      expect(code(await create(body('paused-1'), 'paused-1'))).toBe('AI_STORE_OFFLINE');
    });

    it('says not ready before any menu, and quote and create answer MENU_NOT_PUBLISHED', async () => {
      await app.close();
      build();
      await heartbeat();
      expect(await status()).toEqual({ now: clock.nowIso(), timeZone: 'UTC', ...notReady });
      const q = await quote();
      expect(q.statusCode).toBe(503);
      expect(q.json()).toMatchObject({
        error: {
          code: 'MENU_NOT_PUBLISHED',
          message: 'No menu has been published yet',
          retryable: true,
        },
      });
      expect(code(await create(body('nomenu-1'), 'nomenu-1'))).toBe('MENU_NOT_PUBLISHED');
    });

    it('still answers an order the hub already placed', async () => {
      const pending = create(body('kept-1'), 'kept-1');
      await hubPlaces();
      expect((await pending).statusCode).toBe(201);
      clock.advance(61_000);
      expect((await create(body('kept-1'), 'kept-1')).statusCode).toBe(201);
    });
  });

  describe('limits', () => {
    it('limits quotes per key as the hub does (120 a minute), with Retry-After', async () => {
      for (let i = 0; i < 120; i++)
        expect((await quote(`10.0.${String(i)}.1`)).statusCode).toBe(200);
      const over = await quote('10.9.9.9');
      expect(over.statusCode).toBe(429);
      expect(over.json()).toMatchObject({
        error: { code: 'AI_RATE_LIMITED', retryable: true, details: { retryAfterSeconds: 60 } },
      });
      expect(over.headers['retry-after']).toBe('60');
    });

    it('limits creates per key (20 a minute); a replay of a placed order is free', async () => {
      const pending = create(body('rate-0'), 'rate-0');
      await hubPlaces();
      expect((await pending).statusCode).toBe(201);
      for (let i = 1; i < 20; i++)
        expect(
          (await create({ externalOrderId: `rate-${String(i)}` }, `rate-${String(i)}`)).statusCode,
        ).toBe(400);
      const over = await create(body('rate-20'), 'rate-20');
      expect(over.statusCode).toBe(429);
      expect(code(over)).toBe('AI_RATE_LIMITED');
      expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
      expect((await create(body('rate-0'), 'rate-0')).statusCode).toBe(201);
    });

    it('caps the AI orders waiting for the hub at once', async () => {
      await app.close();
      build({ aiSettings: { createWaitMs: WAIT_MS, maxWaiting: 2 } });
      await publish();
      await heartbeat();
      const a = create(body('cap-a'), 'cap-a');
      const b = create(body('cap-b'), 'cap-b');
      await sleep(30);
      const third = await create(body('cap-c'), 'cap-c');
      expect(third.statusCode).toBe(503);
      expect(code(third)).toBe('AI_STORE_OFFLINE');
      expect((await pull()).map((o) => o.externalOrderId)).toEqual(['cap-a', 'cap-b']);
      await Promise.all([a, b]);
      // Withdrawn orders no longer wait: room again.
      const d = create(body('cap-d'), 'cap-d');
      await sleep(30);
      expect((await pull()).map((o) => o.externalOrderId)).toEqual(['cap-d']);
      await d;
    });

    it('refuses money and unknown fields in a create (strict body)', async () => {
      for (const payload of [
        body('strict-1', { cart: { lines: [{ ...cart.lines[0], priceCents: 1 }] } }),
        body('strict-1', { totalCents: 100 }),
        body('strict-1', { caller: { ...CALLER, email: 'x@example.com' } }),
        body('strict-1', { cart: { ...cart, couponCodes: ['LG2OFF'] } }),
        body('strict-1', { fulfillment: { type: 'PICKUP', deliveryZoneId: 'z1' } }),
      ]) {
        const res = await create(payload, 'strict-1');
        expect(res.statusCode).toBe(400);
        expect(code(res)).toBe('VALIDATION_FAILED');
      }
      const mismatch = await create(body('strict-1'), 'strict-2');
      expect(mismatch.statusCode).toBe(400);
      expect(code(mismatch)).toBe('AI_ORDER_ID_MISMATCH');
      expect(code(await create(body('strict-1'), ''))).toBe('IDEMPOTENCY_KEY_REQUIRED');
      expect(code(await create(body('strict-1'), 'has space'))).toBe('IDEMPOTENCY_KEY_INVALID');
      const delivery = await create(
        body('strict-1', { fulfillment: { type: 'DELIVERY' } }),
        'strict-1',
      );
      expect(delivery.statusCode).toBe(422);
      expect(code(delivery)).toBe('AI_FULFILLMENT_NOT_SUPPORTED');
      const big = await create(
        body('strict-1', { cart: { lines: [{ ...cart.lines[0], quantity: 31 }] } }),
        'strict-1',
      );
      expect(big.statusCode).toBe(422);
      expect(code(big)).toBe('AI_ORDER_TOO_LARGE');
      // The item limit needs no price (the hub's rule since 2026-11-19): a cart that cannot
      // be priced is still held to it, here as on the hub.
      const bigUnpriced = await create(
        body('strict-1', {
          cart: { lines: [{ ...cart.lines[0], itemId: 'no_such_item', quantity: 31 }] },
        }),
        'strict-1',
      );
      expect(bigUnpriced.statusCode).toBe(422);
      expect(code(bigUnpriced)).toBe('AI_ORDER_TOO_LARGE');
      expect(await aiStore.receivedAiOrders(new Date(0), 10)).toEqual([]);
    });

    it('refuses a note that will not fit the hub`s 500 with the hub`s arithmetic', async () => {
      // "AI phone order for Dana Quintero" (32) + " · " (3): 465 characters of room.
      const fits = 'n'.repeat(465);
      const long = await create(
        body('note-1', { fulfillment: { type: 'PICKUP', note: `${fits}n` } }),
        'note-1',
      );
      expect(long.statusCode).toBe(400);
      expect(long.json()).toMatchObject({
        error: { code: 'AI_NOTE_TOO_LONG', message: 'Keep the note to 465 characters or fewer' },
      });
      const ok = create(body('note-1', { fulfillment: { type: 'PICKUP', note: fits } }), 'note-1');
      const o = await next();
      expect(o.fulfillment.note).toBe(fits);
      await ok;
    });
  });

  it('logs ids, codes and timings, never the key, the caller, the note or the cart', async () => {
    const pending = create(body('log-1'), 'log-1');
    const o = await hubPlaces();
    expect((await pending).statusCode).toBe(201);
    await quote();
    await create(body('log-2'), 'log-2'); // withdrawn
    const text = logs.join('\n');
    expect(text).toContain('ai_order_received');
    expect(text).toContain('ai_order_claimed');
    expect(text).toContain(o.id);
    for (const secret of [
      AGENT_KEY,
      HUB_KEY,
      CALLER.name,
      'Quintero',
      CALLER.phone,
      '555 0177',
      '5550177',
      NOTE,
      'gate code',
      'nut allergy',
      'pizza_cheese',
      'pepperoni',
    ])
      expect(text).not.toContain(secret);
    // The note's gate code, as a value of its own (see GATE_CODE_ALONE).
    expect(text).not.toMatch(GATE_CODE_ALONE);
  });

  it('the gate-code check finds the code written out, and not the same digits inside a number', () => {
    for (const leaked of [
      'note: gate code 4417, nut allergy',
      '{"note":"4417"}',
      'code=4417',
      '4417',
    ])
      expect(leaked).toMatch(GATE_CODE_ALONE);
    for (const chance of [
      '"responseTime":3.924417000000176', // what failed the old check on GitHub
      '"time":1795544417491',
      '019a4b2c-4417-7000-8000-00000000aa01',
      'req-44170',
    ])
      expect(chance).not.toMatch(GATE_CODE_ALONE);
  });

  describe('keeping caller details', () => {
    it('forgets the caller once the order is closed and the keeping time has passed', async () => {
      const pending = create(body('keep-1'), 'keep-1');
      const o = await hubPlaces();
      await pending;
      expect((await aiStore.aiOrder(o.id))?.callerPhone).toBe(CALLER.phone);
      clock.advance(23 * 60 * 60_000);
      await heartbeat();
      expect(await aiStore.aiOrder(o.id)).toBeDefined();
      clock.advance(60 * 60_000 + 1);
      await heartbeat(); // the hub's heartbeat sweeps, as for web orders
      expect(await aiStore.aiOrder(o.id)).toBeUndefined();
    });

    it('withdraws an order left waiting by a restart, and forgets a claim never answered', async () => {
      const at = clock.now();
      const stored = (id: string, over: Partial<StoredAiOrder> = {}): StoredAiOrder => ({
        id: aiRelayOrderId('k', id, 0),
        keyId: 'k',
        externalOrderId: id,
        attempt: 0,
        requestHash: 'h',
        status: 'RECEIVED',
        receivedAt: at,
        claimedAt: null,
        closedAt: null,
        callerName: CALLER.name,
        callerPhone: CALLER.phone,
        fulfillment: { type: 'PICKUP' },
        cart: { lines: [], declinedComplimentary: [] },
        menuVersionId: VERSION_ID,
        quotedTotalCents: 100,
        result: null,
        ...over,
      });
      const left = stored('left');
      const held = stored('held', { status: 'CLAIMED', claimedAt: at });
      await aiStore.createAiOrder(left);
      await aiStore.createAiOrder(held);
      // A wait cannot outlive a restart: past the wait (and a margin) it is no longer listed,
      // and a claim cannot take it.
      clock.advance(WAIT_MS + 5_001);
      expect(await pull()).toEqual([]);
      const late = await app.inject({
        method: 'POST',
        url: `/v1/hub/ai-orders/${left.id}/claim`,
        headers: hub,
      });
      expect(code(late)).toBe('AI_ORDER_WITHDRAWN');
      await sweepOrders(memoryOrderingStore(), clock, { aiStore, aiCreateWaitMs: WAIT_MS });
      expect((await aiStore.aiOrder(left.id))?.status).toBe('WITHDRAWN');
      expect((await aiStore.aiOrder(held.id))?.closedAt).toBeNull();
      clock.advance(12 * 60 * 60_000);
      await sweepOrders(memoryOrderingStore(), clock, { aiStore, aiCreateWaitMs: WAIT_MS });
      expect(await aiStore.aiOrder(held.id)).toMatchObject({ status: 'CLAIMED' });
      expect((await aiStore.aiOrder(held.id))?.closedAt).not.toBeNull();
      clock.advance(24 * 60 * 60_000);
      const swept = await sweepOrders(memoryOrderingStore(), clock, {
        aiStore,
        aiCreateWaitMs: WAIT_MS,
      });
      expect(swept.forgotten).toBe(2);
      expect(await aiStore.aiOrder(left.id)).toBeUndefined();
      expect(await aiStore.aiOrder(held.id)).toBeUndefined();
    });
  });

  describe('held hub requests', () => {
    it('holds only a few at once; more are answered at once', async () => {
      const t0 = performance.now();
      const holds = Array.from({ length: AI_MAX_HELD_PULLS }, () => pull(2));
      await sleep(50);
      const extra = await pull(2);
      expect(extra).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(1_000);
      // Other requests are not blocked by the held ones.
      expect((await quote()).statusCode).toBe(200);
      const pending = create(body('held-1'), 'held-1');
      const answered = await Promise.all(holds);
      expect(answered.every((orders) => orders.length === 1)).toBe(true);
      await pending;
    });

    it('lets go of a held request when the service stops', async () => {
      const held = pull(20);
      await sleep(50);
      const t0 = performance.now();
      await app.close();
      expect(await held).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(2_000);
    });

    it('lets go of a held request when the hub hangs up', async () => {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const url = `http://127.0.0.1:${String(address.port)}/v1/hub/ai-orders?hold=20`;
      const aborts = Array.from({ length: AI_MAX_HELD_PULLS }, () => new AbortController());
      const calls = aborts.map((a) =>
        fetch(url, { headers: hub, signal: a.signal }).catch(() => undefined),
      );
      await sleep(100);
      for (const a of aborts) a.abort();
      await Promise.all(calls);
      await sleep(100);
      // Every place is free again: a new request is held (not answered at once).
      const t0 = performance.now();
      const res = await fetch(url.replace('hold=20', 'hold=1'), { headers: hub });
      expect(res.status).toBe(200);
      expect(performance.now() - t0).toBeGreaterThan(800);
    });
  });
});
