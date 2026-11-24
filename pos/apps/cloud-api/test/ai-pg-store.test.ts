import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  AiOrderResponseSchema,
  AiRelayPullSchema,
  type AiOrderForHub,
  type AiOrderResponse,
  type AiRelayResult,
} from '@cassidys/contracts';
import {
  aiRelayOrderId,
  buildOrderingApp,
  memoryOrderingStore,
  sweepOrders,
  type StoredAiOrder,
} from '@cassidys/ordering';
import {
  cassidysMenu,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { migrateOrdering, pgAiRelayStore, pgOrderingStore } from '../src/pg-store';

/**
 * M7-T13 (ADR-0018): AI phone orders in the service's PostgreSQL store. It keeps the promises
 * of the in-memory store when requests arrive together (a claim racing the agent's timeout
 * ends as exactly one outcome; two copies of one create store one order), and with two
 * service instances on one database a create made on one is taken and answered through the
 * other: the waiting create sees the answer by reading the row again.
 */
const base = testDatabaseBaseUrl();
const HUB_KEY = ['hub-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const AGENT_KEY = ['agent-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const hub = { authorization: `Bearer ${HUB_KEY}` };
const LOCATION = '01a1e215-2f77-74e7-938b-a2f205b29536';
const VERSION_ID = '01a1e215-2fd4-7391-a897-5d3bbc6d7a90';
const TIME_ZONE = 'America/Los_Angeles';
const NOW = '2026-11-16T02:01:19.645Z';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!base)('AI phone orders in the PostgreSQL store (M7-T13)', () => {
  let pool: pg.Pool;
  const clock = fakeClock(NOW);
  const document = cassidysMenu(LOCATION);
  const store = () => pgAiRelayStore(pool);
  const order = (externalOrderId: string, over: Partial<StoredAiOrder> = {}): StoredAiOrder => ({
    id: aiRelayOrderId('key-1', externalOrderId, over.attempt ?? 0),
    keyId: 'key-1',
    externalOrderId,
    attempt: 0,
    requestHash: 'h'.repeat(64),
    status: 'RECEIVED',
    receivedAt: clock.now(),
    claimedAt: null,
    closedAt: null,
    callerName: 'Dana',
    callerPhone: '+1 831 555 0100',
    fulfillment: { type: 'PICKUP', note: 'ring' },
    cart: {
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'large',
          quantity: 1,
          modifiers: [{ modifierId: 'pepperoni', action: 'ADD', portion: 'WHOLE' }],
        },
      ],
      declinedComplimentary: [],
    } as unknown as StoredAiOrder['cart'],
    menuVersionId: VERSION_ID,
    quotedTotalCents: 2743,
    result: null,
    ...over,
  });
  const refused: AiRelayResult = { outcome: 'REFUSED', code: 'STORE_CLOSED', message: 'Closed' };

  beforeAll(async () => {
    pool = new pg.Pool({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_ordering_ai'),
      max: 12,
    });
    await pool.query(
      'DROP TABLE IF EXISTS ordering_ai_orders, ordering_orders, ordering_menu, ordering_heartbeat, ordering_schema',
    );
    await migrateOrdering(pool);
  });
  beforeEach(async () => {
    clock.set(NOW);
    await pool.query(
      'TRUNCATE ordering_ai_orders, ordering_orders, ordering_menu, ordering_heartbeat',
    );
  });
  afterAll(async () => {
    await pool.end();
  });

  it('sets up twice without change, and keeps an order as it was given', async () => {
    await migrateOrdering(pool);
    const o = order('keep');
    expect(await store().createAiOrder(o)).toEqual({ order: o, created: true });
    expect(await store().aiOrder(o.id)).toEqual(o);
    expect(await store().activeAiOrder('key-1', 'keep')).toEqual(o);
    expect(await store().activeAiOrder('key-2', 'keep')).toBeUndefined();
    expect(await store().nextAiAttempt('key-1', 'keep')).toBe(1);
    expect(await store().nextAiAttempt('key-1', 'other')).toBe(0);
    const versions = await pool.query<{ version: number }>(
      'SELECT version FROM ordering_schema ORDER BY version',
    );
    expect(versions.rows.map((r) => r.version)).toEqual([1, 2, 3, 4]);
  });

  it('keeps one open order per call id, even for copies arriving together', async () => {
    for (let round = 0; round < 10; round++) {
      const id = `twice-${String(round)}`;
      const copies = await Promise.all(
        [0, 1, 2].map((n) =>
          store().createAiOrder(order(id, { attempt: 0, requestHash: `h${String(n)}` })),
        ),
      );
      expect(copies.filter((c) => c.created)).toHaveLength(1);
      const winner = copies.find((c) => c.created)?.order;
      for (const c of copies) expect(c.order?.id).toBe(winner?.id);
    }
    // A different try number while one is open is refused too (one active per call id).
    expect((await store().createAiOrder(order('twice-0', { attempt: 1 }))).created).toBe(false);
  });

  it('ends a claim racing a withdraw as exactly one, every time', async () => {
    let claimed = 0,
      withdrawn = 0;
    for (let i = 0; i < 60; i++) {
      const o = order(`race-${String(i)}`);
      await store().createAiOrder(o);
      const steps = [
        () => store().claimAiOrder(o.id, new Date(0), clock.now()),
        () => store().withdrawAiOrder(o.id, clock.now()),
      ];
      const [a, b] = await Promise.all(
        i % 2 === 0 ? steps.map((s) => s()) : steps.reverse().map((s) => s()),
      );
      expect(a?.status).toBe(b?.status);
      const final = await store().aiOrder(o.id);
      expect(['CLAIMED', 'WITHDRAWN']).toContain(final?.status);
      if (final?.status === 'CLAIMED') claimed += 1;
      else withdrawn += 1;
      // The loser can never move it on: a claimed order is never withdrawn, nor the reverse.
      if (final?.status === 'CLAIMED')
        expect((await store().withdrawAiOrder(o.id, clock.now()))?.status).toBe('CLAIMED');
      else
        expect((await store().claimAiOrder(o.id, new Date(0), clock.now()))?.status).toBe(
          'WITHDRAWN',
        );
    }
    expect(claimed + withdrawn).toBe(60);
  });

  it('takes one result only, and only after a claim', async () => {
    const o = order('result');
    await store().createAiOrder(o);
    expect((await store().settleAiOrder(o.id, refused, clock.now()))?.status).toBe('RECEIVED');
    await store().claimAiOrder(o.id, new Date(0), clock.now());
    const other: AiRelayResult = { outcome: 'REFUSED', code: 'PRICE_CHANGED', message: 'Price' };
    const [x, y] = await Promise.all([
      store().settleAiOrder(o.id, refused, clock.now()),
      store().settleAiOrder(o.id, other, clock.now()),
    ]);
    expect(x?.result).toEqual(y?.result);
    expect(x?.status).toBe('REFUSED');
    // Claiming a settled order or withdrawing it changes nothing.
    expect((await store().claimAiOrder(o.id, new Date(0), clock.now()))?.status).toBe('REFUSED');
    expect((await store().withdrawAiOrder(o.id, clock.now()))?.status).toBe('REFUSED');
    // A refused call id may be tried again.
    expect(await store().activeAiOrder('key-1', 'result')).toBeUndefined();
    expect(await store().nextAiAttempt('key-1', 'result')).toBe(1);
  });

  it('lists, counts, closes and forgets as the in-memory store does', async () => {
    const old = order('old', { receivedAt: new Date(clock.nowMs() - 20_000) });
    const fresh = order('fresh');
    const held = order('held', { status: 'CLAIMED', claimedAt: clock.now() });
    for (const o of [old, fresh, held]) await store().createAiOrder(o);
    const tenAgo = new Date(clock.nowMs() - 10_000);
    expect((await store().receivedAiOrders(tenAgo, 20)).map((o) => o.id)).toEqual([fresh.id]);
    expect(await store().waitingAiOrders(tenAgo, tenAgo)).toBe(2);
    // An order left from a restart is withdrawn by a claim.
    expect((await store().claimAiOrder(old.id, tenAgo, clock.now()))?.status).toBe('WITHDRAWN');
    clock.advance(13 * 60 * 60_000);
    const swept = await sweepOrders(pgOrderingStore(pool), clock, { aiStore: store() });
    expect(swept.closed).toBe(2); // fresh is now withdrawn, held closed (still CLAIMED)
    expect((await store().aiOrder(fresh.id))?.status).toBe('WITHDRAWN');
    expect(await store().aiOrder(held.id)).toMatchObject({ status: 'CLAIMED' });
    clock.advance(24 * 60 * 60_000 + 1);
    expect((await sweepOrders(pgOrderingStore(pool), clock, { aiStore: store() })).forgotten).toBe(
      3,
    );
    const left = await pool.query('SELECT count(*)::int AS n FROM ordering_ai_orders');
    expect(left.rows[0]).toEqual({ n: 0 });
  });

  describe('two service instances on one database', () => {
    const app = (createWaitMs: number) =>
      buildOrderingApp({
        store: pgOrderingStore(pool),
        aiStore: pgAiRelayStore(pool),
        clock,
        hubKey: HUB_KEY,
        agentKey: AGENT_KEY,
        aiSettings: { createWaitMs, createsPerMinute: 10_000 },
      });
    /** The hub's order for one it placed, with the quote the service gives for the cart. */
    const hubOrder = async (
      a: ReturnType<typeof app>,
      o: AiOrderForHub,
    ): Promise<AiOrderResponse> => {
      const quote = await a.inject({
        method: 'POST',
        url: '/v1/integrations/ai-orders/quote',
        headers: { 'x-api-key': AGENT_KEY },
        payload: { fulfillment: o.fulfillment, cart: o.cart },
      });
      return AiOrderResponseSchema.parse({
        orderId: o.id,
        externalOrderId: o.externalOrderId,
        revision: 1,
        status: 'WAITING_FOR_STAFF',
        menuVersionId: o.menuVersionId,
        quote: quote.json<unknown>(),
      });
    };
    const placed = async (a: ReturnType<typeof app>, o: AiOrderForHub): Promise<AiRelayResult> => ({
      outcome: 'PLACED',
      order: await hubOrder(a, o),
    });
    const setUp = async (a: ReturnType<typeof app>) => {
      await a.inject({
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
      await a.inject({
        method: 'POST',
        url: '/v1/hub/heartbeat',
        headers: hub,
        payload: { accepting: true },
      });
    };
    const create = (a: ReturnType<typeof app>, id: string) =>
      a.inject({
        method: 'POST',
        url: '/v1/integrations/ai-orders',
        headers: { 'x-api-key': AGENT_KEY, 'idempotency-key': id },
        payload: {
          externalOrderId: id,
          caller: { name: 'Dana', phone: '+1 831 555 0100' },
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [{ itemId: 'pizza_cheese', variantId: 'large' }] },
        },
      });
    const pull = async (a: ReturnType<typeof app>, hold: number) =>
      AiRelayPullSchema.parse(
        (
          await a.inject({
            method: 'GET',
            url: `/v1/hub/ai-orders?hold=${String(hold)}`,
            headers: hub,
          })
        ).json(),
      ).orders;

    it('takes an order made on one instance through the other, and the waiting create hears it', async () => {
      const agentSide = app(3_000);
      const hubSide = app(3_000);
      await setUp(agentSide);
      try {
        // The hub's held request is on the other instance: it finds the order by its poll.
        const held = pull(hubSide, 5);
        await sleep(50);
        const t0 = performance.now();
        const pending = create(agentSide, 'two-1');
        const [o] = await held;
        expect(o?.externalOrderId).toBe('two-1');
        expect(performance.now() - t0).toBeLessThan(1_500);
        const claimed = await hubSide.inject({
          method: 'POST',
          url: `/v1/hub/ai-orders/${o!.id}/claim`,
          headers: hub,
        });
        expect(claimed.json()).toEqual({ claimed: true });
        await hubSide.inject({
          method: 'POST',
          url: `/v1/hub/ai-orders/${o!.id}/result`,
          headers: hub,
          payload: await placed(hubSide, o!),
        });
        const res = await pending;
        expect(res.statusCode).toBe(201);
        expect(performance.now() - t0).toBeLessThan(2_500);
        expect(res.json()).toEqual(JSON.parse(JSON.stringify(await hubOrder(hubSide, o!))));
      } finally {
        await agentSide.close();
        await hubSide.close();
      }
    });

    it('ends a claim racing the timeout as exactly one outcome, across instances', async () => {
      const agentSide = app(80);
      const hubSide = app(80);
      await setUp(agentSide);
      try {
        for (let i = 0; i < 20; i++) {
          const started = performance.now();
          const pending = create(agentSide, `race-app-${String(i)}`);
          let o: AiOrderForHub | undefined;
          while (o === undefined) [o] = await pull(hubSide, 0);
          await sleep(Math.max(0, 80 - (performance.now() - started) + ((i % 5) - 2) * 10));
          const claim = await hubSide.inject({
            method: 'POST',
            url: `/v1/hub/ai-orders/${o.id}/claim`,
            headers: hub,
          });
          if (claim.statusCode === 200)
            await hubSide.inject({
              method: 'POST',
              url: `/v1/hub/ai-orders/${o.id}/result`,
              headers: hub,
              payload: await placed(hubSide, o),
            });
          const res = await pending;
          const final = await store().aiOrder(o.id);
          if (claim.statusCode === 200) {
            expect([201, 504]).toContain(res.statusCode);
            expect(final?.status).toBe('PLACED');
          } else {
            expect(claim.json<{ error: { code: string } }>().error.code).toBe('AI_ORDER_WITHDRAWN');
            expect(res.statusCode).toBe(409);
            expect(final?.status).toBe('WITHDRAWN');
          }
        }
      } finally {
        await agentSide.close();
        await hubSide.close();
      }
    });
  });

  it('forgets the caller with the order, by the service`s own sweep', async () => {
    const o = order('forget', { status: 'CLAIMED', claimedAt: clock.now() });
    await store().createAiOrder(o);
    await store().settleAiOrder(o.id, refused, clock.now());
    clock.advance(24 * 60 * 60_000);
    expect((await sweepOrders(memoryOrderingStore(), clock, { aiStore: store() })).forgotten).toBe(
      1,
    );
    const rows = await pool.query(
      'SELECT * FROM ordering_ai_orders WHERE caller_phone IS NOT NULL',
    );
    expect(rows.rowCount).toBe(0);
  });
});
