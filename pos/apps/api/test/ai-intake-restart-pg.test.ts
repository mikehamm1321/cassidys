import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { QuoteResultSchema, type AiOrderForHub } from '@cassidys/contracts';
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
import { buildApp, type AppDeps } from '../src/app';
import { loadConfig } from '../src/config';
import { AI_RELAY_UNRECORDED_GRACE_MS, aiRelayHub } from '../src/online/ai-intake';
import { httpAiRelayClient } from '../src/online/client';
import { FakeOrderingService, fakeServiceKey } from './ai-intake-fake-service';

/**
 * M7-T13: the exactly-once parts that need more than one hub process: a restart between
 * making an order and answering it, two hub processes (only one takes phone orders), and a
 * shutdown that ends the held request at once.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('AI phone order intake across restarts and processes (M7-T13)', () => {
  let db: Db;
  let agentKey = '';
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const service = new FakeOrderingService(fakeServiceKey());
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_intake_restart'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'ai_restart',
        name: 'AI restart',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    agentKey = (
      await new IntegrationKeyStore(db).create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Quotes only',
        scope: 'ai-orders',
        now: clock.now(),
      })
    ).key;
    await service.start();
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await service.close();
    await db.destroy();
    expect(service.violations).toEqual([]);
  });

  /** One hub process; `tag` marks its pulls at the fake service. */
  const hub = async (tag: string, aiRelay: AppDeps['aiRelay'] = {}) => {
    const tagged: typeof fetch = (input, init) =>
      fetch(input, { ...init, headers: { ...(init?.headers as object), 'x-test-hub': tag } });
    const app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'ai_restart',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
        ONLINE_ORDERING_URL: service.url,
        ONLINE_ORDERING_KEY: service.key,
        AI_ORDERS_VIA_ORDERING_SERVICE: 'on',
      }),
      db,
      clock,
      outbox: { enabled: false },
      online: { loop: false },
      aiRelay: {
        client: httpAiRelayClient(service.url, service.key, { fetch: tagged }),
        standbyMs: 100,
        ...aiRelay,
      },
    });
    apps.push(app);
    await app.ready();
    return app;
  };
  const until = async (done: () => boolean, ms = 5_000) => {
    const end = performance.now() + ms;
    while (!done() && performance.now() < end) await new Promise((r) => setTimeout(r, 20));
    return done();
  };
  const phoneOrder = async (
    app: FastifyInstance,
    over: Partial<AiOrderForHub> = {},
  ): Promise<Omit<AiOrderForHub, 'id' | 'receivedAt'> & { id?: string }> => {
    const cart = {
      lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 2, modifiers: [] }],
      declinedComplimentary: [],
    };
    const quote = QuoteResultSchema.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/integrations/ai-orders/quote',
          headers: { 'x-api-key': agentKey },
          payload: { fulfillment: { type: 'PICKUP' }, cart },
        })
      ).json(),
    );
    if (!quote.ok) throw new Error('unpriceable test cart');
    return {
      externalOrderId: `call-${systemIdGen.next().slice(-12)}`,
      caller: { name: 'Robin', phone: '+1 831 555 0123' },
      fulfillment: { type: 'PICKUP' },
      cart,
      menuVersionId: systemIdGen.next(),
      quotedTotalCents: quote.totalCents,
      ...over,
    };
  };
  const stored = async (app: FastifyInstance, id: string) => (await app.orders?.get(id))!;

  it('after a restart, answers what was made but never answered, and takes what still waits', async () => {
    // The hub that crashed: it claimed and made these, and died before answering.
    const before = await hub('before', { loop: false });
    const crashed = aiRelayHub(before, before.orders!, db);
    const made = async (over: Partial<AiOrderForHub> = {}) => {
      const entry = service.receive(await phoneOrder(before, over), 'CLAIMED');
      await crashed.create(entry.order, () => undefined);
      return entry;
    };
    const placed = await made();
    const dearer = await made({ quotedTotalCents: 100 });
    const unrecorded = await made();
    // The crash came between the order and its request row.
    await db.deleteFrom('ai_order_requests').where('order_id', '=', unrecorded.order.id).execute();
    // And one the ordering service still lists: never claimed before the crash.
    const waiting = service.receive(await phoneOrder(before));
    await before.close();

    // The restarted hub, later than the moment a record could still be on its way (a draft
    // younger than that is left alone: test/ai-intake-two-hubs.test.ts).
    clock.advance(AI_RELAY_UNRECORDED_GRACE_MS + 1_000);
    const after = await hub('after');
    expect(
      await until(() => [placed, dearer, unrecorded, waiting].every((e) => e.results.length > 0)),
    ).toBe(true);

    expect(placed.results).toEqual([
      {
        outcome: 'PLACED',
        order: expect.objectContaining({
          orderId: placed.order.id,
          externalOrderId: placed.order.externalOrderId,
          revision: 1,
          status: 'WAITING_FOR_STAFF',
        }) as unknown,
      },
    ]);
    expect((await stored(after, placed.order.id)).fulfillmentStatus).toBe('DRAFT');

    expect(dearer.results[0]).toMatchObject({ outcome: 'REFUSED', code: 'PRICE_CHANGED' });
    expect((await stored(after, dearer.order.id)).fulfillmentStatus).toBe('CANCELLED');

    // No record of the call: the draft is taken back and the agent hears "no".
    expect(unrecorded.results[0]).toMatchObject({ outcome: 'REFUSED', code: 'HUB_CANNOT_TAKE_IT' });
    expect((await stored(after, unrecorded.order.id)).fulfillmentStatus).toBe('CANCELLED');

    expect(waiting.results[0]).toMatchObject({ outcome: 'PLACED' });
    expect(waiting.claims).toBe(1);
    for (const e of [placed, dearer, unrecorded, waiting])
      expect(
        (await db.selectFrom('orders').select('id').where('id', '=', e.order.id).execute()).length,
      ).toBe(1);
    await after.close();
  });

  it('lets one hub process at a time hold the pull', async () => {
    service.switches.holdCapMs = 150;
    try {
      const first = await hub('first', { minPullMs: 50 });
      expect(await until(() => service.pulls.some((p) => p.hub === 'first'))).toBe(true);
      // A second process starts: it takes the lease over, the first one stands by.
      const second = await hub('second', { minPullMs: 50 });
      expect(await until(() => service.pulls.some((p) => p.hub === 'second'))).toBe(true);
      await new Promise((r) => setTimeout(r, 600));
      const settledAt = performance.now();
      await new Promise((r) => setTimeout(r, 1_000));
      const recent = service.pulls.filter((p) => p.startedAt >= settledAt);
      expect(recent.length).toBeGreaterThan(2);
      expect(new Set(recent.map((p) => p.hub))).toEqual(new Set(['second']));
      // An order is made once, by the one holding the pull.
      const answer = await service.agentCreate(await phoneOrder(second));
      expect(answer.status).toBe(201);
      expect(answer.entry.claims).toBe(1);
      expect(answer.entry.results).toHaveLength(1);
      await second.close();
      await first.close();
    } finally {
      service.switches.holdCapMs = undefined;
    }
  });

  it('does not spin when the service answers at once because four pulls are already held', async () => {
    // Four pulls held by someone else (the real service holds at most four).
    const blockers = new AbortController();
    const held = Array.from({ length: 4 }, () =>
      fetch(`${service.url}/v1/hub/ai-orders?hold=25`, {
        headers: { authorization: `Bearer ${service.key}`, 'x-test-hub': 'blocker' },
        signal: blockers.signal,
      }).catch(() => undefined),
    );
    try {
      expect(await until(() => service.pulls.filter((p) => p.hub === 'blocker').length === 4)).toBe(
        true,
      );
      const app = await hub('crowded');
      await new Promise((r) => setTimeout(r, 3_000));
      const pulls = service.pulls.filter((p) => p.hub === 'crowded');
      // Each answered at once and empty; about one a second, never a spin.
      expect(pulls.length).toBeGreaterThanOrEqual(2);
      expect(pulls.length).toBeLessThanOrEqual(4);
      expect(pulls.every((p) => p.overflow)).toBe(true);
      await app.close();
    } finally {
      blockers.abort();
      await Promise.all(held);
    }
  });

  it('ends the held request at once when the hub stops', async () => {
    const app = await hub('stopping');
    expect(
      await until(() => service.pulls.some((p) => p.hub === 'stopping' && p.hold === 20)),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    const pull = service.pulls.findLast((p) => p.hub === 'stopping');
    expect(pull?.endedAt).toBeUndefined();
    const started = performance.now();
    await app.close();
    const took = performance.now() - started;
    expect(took).toBeLessThan(1_000);
    expect(await until(() => pull?.abandoned === true, 1_000)).toBe(true);
    // Nothing pulls after the stop.
    const count = service.pulls.filter((p) => p.hub === 'stopping').length;
    await new Promise((r) => setTimeout(r, 300));
    expect(service.pulls.filter((p) => p.hub === 'stopping').length).toBe(count);
  });
});
