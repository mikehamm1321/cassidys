import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiOrderCreateRequestSchema,
  AiOrderResponseSchema,
  AiRelayPullSchema,
  AiRelayResultSchema,
  PricingContextSchema,
  type AiOrderForHub,
  type AiOrderResponse,
  type AiRelayResult,
} from '@cassidys/contracts';
import { clarifyForAgent, price } from '@cassidys/pricing';
import { cassidysMenu, fakeClock } from '@cassidys/testing';
import {
  buildOrderingApp,
  memoryAiRelayStore,
  memoryOrderingStore,
  type AiRelayStore,
  type StoredAiOrder,
} from '../src/index';

/**
 * M7-T13 (ADR-0018): an AI phone order through the ordering service. The agent's create is
 * stored, the hub (a fake here, as the real one will: held pull, claim, result) takes it, and
 * the agent hears the hub's answer, or that nothing was placed, or that it is unconfirmed.
 * Exactly once: never a second order for one call id, never "placed" before the hub said so.
 */
const HUB_KEY = ['hub-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const AGENT_KEY = ['agent-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const agent = { 'x-api-key': AGENT_KEY };
const hub = { authorization: `Bearer ${HUB_KEY}` };
const LOCATION = '01a1e215-2f77-74e7-938b-a2f205b29536';
const VERSION_ID = '01a1e215-2fd4-7391-a897-5d3bbc6d7a90';
const TIME_ZONE = 'America/Los_Angeles';
const NOW = '2026-11-16T02:01:19.645Z';
const WAIT_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('AI phone orders through the ordering service (M7-T13)', () => {
  let app: FastifyInstance;
  let aiStore: AiRelayStore;
  const clock = fakeClock(NOW);
  const document = cassidysMenu(LOCATION);

  const cart = (extra: object = {}) => ({
    lines: [
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        modifiers: [{ modifierId: 'pepperoni' }],
        ...extra,
      },
    ],
  });
  const body = (id: string, over: Record<string, unknown> = {}) => ({
    externalOrderId: id,
    caller: { name: 'Dana', phone: '+1 831 555 0100' },
    fulfillment: { type: 'PICKUP', note: 'ring the bell' },
    cart: cart(),
    ...over,
  });
  const create = (payload: { externalOrderId: string }, key = payload.externalOrderId) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/ai-orders',
      headers: { ...agent, 'idempotency-key': key },
      payload,
    });
  const pull = async (hold = 0) => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/hub/ai-orders?hold=${String(hold)}`,
      headers: hub,
    });
    expect(res.statusCode).toBe(200);
    return AiRelayPullSchema.parse(res.json()).orders;
  };
  /** The first order the hub sees, waiting for it as the hub does. */
  const next = async () => {
    for (let i = 0; i < 50; i++) {
      const [order] = await pull(1);
      if (order !== undefined) return order;
    }
    throw new Error('no phone order arrived');
  };
  const claim = (id: string) =>
    app.inject({ method: 'POST', url: `/v1/hub/ai-orders/${id}/claim`, headers: hub });
  const answer = (id: string, result: AiRelayResult) =>
    app.inject({
      method: 'POST',
      url: `/v1/hub/ai-orders/${id}/result`,
      headers: hub,
      payload: result,
    });
  /** What the hub's own route answers for an order it placed (its own quote). */
  const hubOrder = (o: AiOrderForHub): AiOrderResponse => {
    const quote = price(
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
    if (!quote.ok) throw new Error('test cart must price');
    return AiOrderResponseSchema.parse({
      orderId: o.id,
      externalOrderId: o.externalOrderId,
      revision: 1,
      status: 'WAITING_FOR_STAFF',
      menuVersionId: o.menuVersionId,
      quote: { ...quote, menuVersionId: o.menuVersionId },
    });
  };
  const placed = (o: AiOrderForHub): AiRelayResult =>
    AiRelayResultSchema.parse({ outcome: 'PLACED', order: hubOrder(o) });
  /** The whole fake hub: take the next order, claim it, place it. */
  const hubPlacesNext = async () => {
    const o = await next();
    expect((await claim(o.id)).json()).toEqual({ claimed: true });
    expect((await answer(o.id, placed(o))).statusCode).toBe(200);
    return o;
  };
  const errorOf = (res: { json: () => unknown }) =>
    (
      res.json() as {
        error: { code: string; message: string; retryable: boolean; details?: unknown };
      }
    ).error;

  /** Every order the store took, in order (the store wrapped to keep a note of them). */
  let made: StoredAiOrder[] = [];
  const build = (settings: Record<string, number> = {}) => {
    const inner = memoryAiRelayStore();
    made = [];
    aiStore = {
      ...inner,
      createAiOrder: async (order) => {
        const result = await inner.createAiOrder(order);
        if (result.created) made.push(order);
        return result;
      },
    };
    app = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      hubKey: HUB_KEY,
      agentKey: AGENT_KEY,
      aiStore,
      aiSettings: { createWaitMs: WAIT_MS, ...settings },
    });
  };
  const open = async () => {
    expect(
      (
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
        })
      ).statusCode,
    ).toBe(200);
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  };
  beforeEach(async () => {
    clock.set(NOW);
    build();
    await open();
  });
  afterEach(async () => {
    await app.close();
  });

  it('places an order the hub placed, and answers exactly the hub`s order', async () => {
    const pending = create(body('call-1'));
    const o = await next();
    // What the hub is given: the agent's order, its quote and the menu it was priced with.
    expect(o).toMatchObject({
      externalOrderId: 'call-1',
      caller: { name: 'Dana', phone: '+1 831 555 0100' },
      fulfillment: { type: 'PICKUP', note: 'ring the bell' },
      menuVersionId: VERSION_ID,
      quotedTotalCents: 2743,
    });
    expect(o.cart).toEqual(AiOrderCreateRequestSchema.parse(body('call-1')).cart);
    expect((await claim(o.id)).json()).toEqual({ claimed: true });
    const result = placed(o);
    expect((await answer(o.id, result)).json()).toEqual({ id: o.id, status: 'PLACED' });
    const res = await pending;
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual(JSON.parse(JSON.stringify(hubOrder(o))));
    expect(await pull()).toEqual([]);
  });

  it('wakes a held hub request the moment an order arrives', async () => {
    const t0 = performance.now();
    const held = pull(10);
    await sleep(50);
    const pending = create(body('call-wake'));
    const [o] = await held;
    expect(o?.externalOrderId).toBe('call-wake');
    expect(performance.now() - t0).toBeLessThan(1_500);
    expect((await claim(o!.id)).statusCode).toBe(200);
    await answer(o!.id, placed(o!));
    expect((await pending).statusCode).toBe(201);
  });

  it('never says placed before the hub`s result, even after a claim', async () => {
    let settled = false;
    const pending = create(body('call-claimed')).then((res) => {
      settled = true;
      return res;
    });
    const o = await next();
    await claim(o.id);
    await sleep(WAIT_MS / 2);
    expect(settled).toBe(false);
    await answer(o.id, placed(o));
    expect((await pending).statusCode).toBe(201);
  });

  it.each([
    ['PRICE_CHANGED', 409, 'AI_ORDER_PRICE_CHANGED', false],
    ['ORDER_NOT_PRICEABLE', 422, 'ORDER_NOT_PRICEABLE', false],
    // As the hub's own route: one code, the reasons in `details` (found by the end-to-end test).
    ['ITEM_UNAVAILABLE', 422, 'ORDER_NOT_PRICEABLE', false],
    ['STORE_CLOSED', 422, 'ORDER_NOT_PRICEABLE', false],
    ['AI_ORDER_TOO_LARGE', 422, 'AI_ORDER_TOO_LARGE', false],
    ['AI_FULFILLMENT_NOT_SUPPORTED', 422, 'AI_FULFILLMENT_NOT_SUPPORTED', false],
    ['AI_NOTE_TOO_LONG', 400, 'AI_NOTE_TOO_LONG', false],
    ['HUB_CANNOT_TAKE_IT', 503, 'AI_STORE_OFFLINE', true],
  ] as const)('answers the refusal %s as %i %s', async (code, status, agentCode, retryable) => {
    const pending = create(body(`call-${code}`));
    const o = await next();
    await claim(o.id);
    const details = { errors: [{ code: 'X' }], clarifications: [] };
    const message = `The hub says no: ${code}`;
    expect((await answer(o.id, { outcome: 'REFUSED', code, message, details })).statusCode).toBe(
      200,
    );
    const res = await pending;
    expect(res.statusCode).toBe(status);
    expect(errorOf(res)).toEqual({
      code: agentCode,
      message:
        code === 'ITEM_UNAVAILABLE' || code === 'STORE_CLOSED'
          ? 'The order cannot be priced as it stands; fix the listed problems and retry'
          : message,
      retryable,
      ...(status < 500 ? { details } : {}),
      requestId: expect.any(String) as string,
    });
    if (status === 503) expect(errorOf(res)).not.toHaveProperty('details');
  });

  it('withdraws an order nobody claimed in time: 409, and the hub can never take it after', async () => {
    const res = await create(body('call-late'));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toMatchObject({ code: 'AI_ORDER_NOT_PLACED', retryable: false });
    expect(await pull()).toEqual([]);
    expect(await aiStore.receivedAiOrders(new Date(0), 10)).toEqual([]);
    // The hub finds it late (it had pulled it): the claim and any answer are refused.
    const stored = await storedUnder('call-late');
    expect(stored.status).toBe('WITHDRAWN');
    const late = await claim(stored.id);
    expect(late.statusCode).toBe(409);
    expect(errorOf(late).code).toBe('AI_ORDER_WITHDRAWN');
    const after = await answer(stored.id, {
      outcome: 'REFUSED',
      code: 'HUB_CANNOT_TAKE_IT',
      message: 'late',
    });
    expect(after.statusCode).toBe(409);
    expect(errorOf(after).code).toBe('AI_ORDER_WITHDRAWN');
    expect((await storedUnder('call-late')).status).toBe('WITHDRAWN');
  });

  it('answers 504 for a claimed order with no answer yet; the same call then gets the result', async () => {
    const first = create(body('call-slow'));
    const o = await next();
    await claim(o.id);
    const res = await first;
    expect(res.statusCode).toBe(504);
    expect(errorOf(res)).toMatchObject({ code: 'AI_ORDER_UNCONFIRMED', retryable: true });
    expect((await storedUnder('call-slow')).status).toBe('CLAIMED');
    // The agent asks again with the same id and body: it waits, and hears the hub's answer.
    const again = create(body('call-slow'));
    await sleep(50);
    await answer(o.id, placed(o));
    const done = await again;
    expect(done.statusCode).toBe(201);
    expect(done.json<AiOrderResponse>().orderId).toBe(o.id);
  });

  it('ends a claim racing the timeout as exactly one outcome, every time', async () => {
    await app.close();
    build({ createWaitMs: 60, createsPerMinute: 10_000 });
    await open();
    const outcomes = { placed: 0, withdrawn: 0, unconfirmed: 0 };
    for (let i = 0; i < 40; i++) {
      const started = performance.now();
      const pending = create(body(`race-${String(i)}`));
      const o = await next();
      // Claim around the moment the wait ends: sometimes before, sometimes after.
      const at = 60 - (performance.now() - started) + ((i % 9) - 4) * 3;
      await sleep(Math.max(0, at));
      const claimed = await claim(o.id);
      if (claimed.statusCode === 200) await answer(o.id, placed(o));
      const res = await pending;
      const stored = await aiStore.aiOrder(o.id);
      if (claimed.statusCode === 200) {
        // Taken by the hub: never "not placed"; the order is the hub's.
        expect([201, 504]).toContain(res.statusCode);
        expect(stored?.status).toBe('PLACED');
        if (res.statusCode === 201) outcomes.placed += 1;
        else outcomes.unconfirmed += 1;
      } else {
        expect(errorOf(claimed).code).toBe('AI_ORDER_WITHDRAWN');
        expect(res.statusCode).toBe(409);
        expect(errorOf(res).code).toBe('AI_ORDER_NOT_PLACED');
        expect(stored?.status).toBe('WITHDRAWN');
        outcomes.withdrawn += 1;
      }
    }
    expect(outcomes.placed + outcomes.withdrawn + outcomes.unconfirmed).toBe(40);
  });

  describe('one call id, one order', () => {
    it('two copies arriving together make one order and get one answer', async () => {
      const a = create(body('call-twice'));
      const b = create(body('call-twice'));
      const o = await next();
      await sleep(20);
      expect(await pull()).toHaveLength(1);
      await claim(o.id);
      await answer(o.id, placed(o));
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.statusCode).toBe(201);
      expect(rb.statusCode).toBe(201);
      expect(ra.json()).toEqual(rb.json());
    });

    it('refuses a different body under an id that is waiting, claimed or placed', async () => {
      const changed = body('call-change', { cart: cart({ quantity: 2 }) });
      const pending = create(body('call-change'));
      const o = await next();
      const whileReceived = await create(changed);
      expect(whileReceived.statusCode).toBe(422);
      expect(errorOf(whileReceived)).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      await claim(o.id);
      expect(errorOf(await create(changed)).code).toBe('IDEMPOTENCY_KEY_REUSED');
      await answer(o.id, placed(o));
      expect((await pending).statusCode).toBe(201);
      const whilePlaced = await create(changed);
      expect(whilePlaced.statusCode).toBe(422);
      expect(errorOf(whilePlaced).code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await pull()).toEqual([]);
    });

    it('answers a placed order again as it was, marked as a replay', async () => {
      const pending = create(body('call-replay'));
      const o = await hubPlacesNext();
      const first = await pending;
      const again = await create(body('call-replay'));
      expect(again.statusCode).toBe(201);
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(again.json()).toEqual(first.json());
      expect(again.json<AiOrderResponse>().orderId).toBe(o.id);
      expect(await pull()).toEqual([]);
    });

    it('takes the same call again as a new try after it was withdrawn or refused', async () => {
      expect((await create(body('call-retry'))).statusCode).toBe(409);
      const withdrawn = await storedUnder('call-retry');
      // Same body again: a new order with a new id (the hub never saw the first).
      const second = create(body('call-retry'));
      const o2 = await next();
      expect(o2.id).not.toBe(withdrawn.id);
      await claim(o2.id);
      await answer(o2.id, { outcome: 'REFUSED', code: 'PRICE_CHANGED', message: 'New price' });
      expect((await second).statusCode).toBe(409);
      // Refused: a third try, also new, and this one is placed.
      const third = create(body('call-retry'));
      const o3 = await next();
      expect(new Set([withdrawn.id, o2.id, o3.id]).size).toBe(3);
      await claim(o3.id);
      await answer(o3.id, placed(o3));
      expect((await third).statusCode).toBe(201);
    });

    it('stores nothing for a cart that cannot be priced; the corrected one follows under the same id', async () => {
      const unpriceable = body('call-fix', {
        cart: { lines: [{ itemId: 'soda_2l', variantId: 'regular' }] },
      });
      const res = await create(unpriceable);
      expect(res.statusCode).toBe(422);
      const parsed = AiOrderCreateRequestSchema.parse(unpriceable);
      const expected = price(
        { ...parsed.cart, couponCodes: [] },
        document,
        PricingContextSchema.parse({
          locationId: LOCATION,
          at: clock.nowIso(),
          channel: 'AI_PHONE',
          fulfillmentType: 'PICKUP',
          timeZone: TIME_ZONE,
        }),
      );
      if (expected.ok) throw new Error('must not price');
      expect(errorOf(res)).toEqual({
        code: 'ORDER_NOT_PRICEABLE',
        message: 'The order cannot be priced as it stands; fix the listed problems and retry',
        retryable: false,
        details: JSON.parse(
          JSON.stringify({
            errors: expected.errors,
            clarifications: clarifyForAgent(expected.errors, parsed.cart, document, {
              at: clock.nowIso(),
              timeZone: TIME_ZONE,
            }),
          }),
        ) as unknown,
        requestId: expect.any(String) as string,
      });
      expect(await pull()).toEqual([]);
      const fixed = create(
        body('call-fix', {
          cart: {
            lines: [
              { itemId: 'soda_2l', variantId: 'regular', modifiers: [{ modifierId: 'coke' }] },
            ],
          },
        }),
      );
      await hubPlacesNext();
      expect((await fixed).statusCode).toBe(201);
    });
  });

  describe('the hub`s side', () => {
    it('lists only orders waiting, oldest first; checks the hold', async () => {
      expect(await pull()).toEqual([]);
      const a = create(body('list-a'));
      await sleep(5);
      clock.advance(1);
      const b = create(body('list-b'));
      await sleep(30);
      expect((await pull()).map((o) => o.externalOrderId)).toEqual(['list-a', 'list-b']);
      for (const hold of ['26', '-1', 'x'])
        expect(
          (await app.inject({ method: 'GET', url: `/v1/hub/ai-orders?hold=${hold}`, headers: hub }))
            .statusCode,
        ).toBe(400);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/hub/ai-orders?other=1', headers: hub }))
          .statusCode,
      ).toBe(400);
      await Promise.all([a, b]);
    });

    it('claims idempotently and takes one answer only', async () => {
      const pending = create(body('call-once'));
      const o = await next();
      const unknown = '01a1e215-0000-8000-8000-000000000000';
      expect((await claim(unknown)).statusCode).toBe(404);
      const early = await answer(o.id, placed(o));
      expect(early.statusCode).toBe(409);
      expect(errorOf(early).code).toBe('AI_ORDER_NOT_CLAIMED');
      expect((await claim(o.id)).json()).toEqual({ claimed: true });
      expect((await claim(o.id)).json()).toEqual({ claimed: true });
      // An order that is not this one is refused, and changes nothing.
      const wrong = await answer(o.id, {
        outcome: 'PLACED',
        order: { ...hubOrder(o), externalOrderId: 'someone-else' },
      });
      expect(wrong.statusCode).toBe(422);
      expect(errorOf(wrong).code).toBe('AI_RESULT_MISMATCH');
      expect((await answer(o.id, placed(o))).statusCode).toBe(200);
      expect((await answer(o.id, placed(o))).statusCode).toBe(200);
      const other = await answer(o.id, { outcome: 'REFUSED', code: 'STORE_CLOSED', message: 'no' });
      expect(other.statusCode).toBe(409);
      expect(errorOf(other).code).toBe('AI_ORDER_SETTLED');
      expect((await claim(o.id)).statusCode).toBe(409);
      expect((await pending).statusCode).toBe(201);
      expect((await aiStore.aiOrder(o.id))?.result).toEqual(placed(o));
    });

    it('validates the result body with the frozen schema', async () => {
      const pending = create(body('call-bad-result'));
      const o = await next();
      await claim(o.id);
      for (const payload of [
        { outcome: 'MAYBE' },
        { outcome: 'REFUSED', code: 'NOPE', message: 'x' },
        { outcome: 'REFUSED', code: 'STORE_CLOSED', message: '' },
        { outcome: 'PLACED', order: { ...hubOrder(o), extra: 1 } },
      ])
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/v1/hub/ai-orders/${o.id}/result`,
              headers: hub,
              payload,
            })
          ).statusCode,
        ).toBe(400);
      await answer(o.id, placed(o));
      expect((await pending).statusCode).toBe(201);
    });
  });

  /** The latest try stored under a call id, as it is now. */
  async function storedUnder(externalOrderId: string): Promise<StoredAiOrder> {
    const last = made.filter((o) => o.externalOrderId === externalOrderId).pop();
    const now = last === undefined ? undefined : await aiStore.aiOrder(last.id);
    if (now === undefined) throw new Error(`nothing stored under ${externalOrderId}`);
    return now;
  }
});
