import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import {
  AiOrderRequestViewSchema,
  AiOrderResponseSchema,
  QuoteResultSchema,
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
  buildOrderingApp,
  memoryAiRelayStore,
  memoryOrderingStore,
  type AiRelayStore,
  type StoredAiOrder,
} from '@cassidys/ordering';
import {
  cassidysMenu,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { AI_RELAY_ACTOR } from '../src/orders/ai-create';
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';
import { scenarios, type Scenario } from './ai-calls/scenarios';
import { judgeCall, type CallEnd, type Verdict } from './ai-calls/judge';
import {
  AGENT_KEY,
  HUB_KEY,
  ORDERING_URL,
  hubClients,
  injectFetch,
  type WireCall,
  type WireSwitches,
} from './ai-relay-e2e-wiring';

/**
 * M7-T13 end to end (ADR-0018): the REAL ordering service (`buildOrderingApp`, in-memory
 * stores) and the REAL hub (`buildApp` on its own PostgreSQL database, Cassidy's menu
 * published as `pnpm db:seed` publishes it, AI_ORDERS_VIA_ORDERING_SERVICE=on) in one
 * process, joined by the hub's own HTTP clients over `app.inject` (ai-relay-e2e-wiring.ts).
 * Every agent request goes to the ORDERING app with the agent key; the hub takes the order
 * through its real intake loop (held pull, claim, createAiOrder, result).
 *
 * Time: both apps share one fake clock for everything that reads a clock (heartbeat age,
 * sweeps, limits, order times, the hub's leases and orders). Real time is unavoidable for
 * the service's create wait and the held pull (both `performance.now`), and for the hub's
 * loop waits (its `now` is monotonic). They are kept short through the settings both sides
 * expose: the create wait is WAIT_MS (instead of 8 s) and the hub holds its pull HOLD_SECONDS.
 */

const base = testDatabaseBaseUrl();
const SLUG = 'ai_relay_e2e';
/** 19:00 on a Wednesday in the shop's zone (America/Los_Angeles, as the seed): before last order. */
const START = '2026-11-12T03:00:00.000Z';
const WAIT_MS = 2_500;
const HOLD_SECONDS = 5;

const ALL = scenarios();
/** Through the service only quote and create exist (ADR-0018 item 7): skipped by rule, counted. */
const skipped = (s: Scenario) => s.steps.some((st) => st.do === 'revise' || st.do === 'cancel');
const RUN = ALL.filter((s) => !skipped(s));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await done()) return true;
    await sleep(25);
  }
  return done();
};
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** Status and body of an answer, without the request id (each app makes its own). */
const comparable = (res: LightMyRequestResponse) => {
  const body = res.body === '' ? null : (JSON.parse(res.body) as unknown);
  const error = isRecord(body) ? body['error'] : undefined;
  if (isRecord(error)) delete error['requestId'];
  return { status: res.statusCode, body };
};
const errorOf = (res: LightMyRequestResponse) =>
  res.json<{ error: { code: string; message: string; details?: unknown } }>().error;

interface Hub {
  app: FastifyInstance;
  switches: WireSwitches;
}

describe.skipIf(!base)('M7-T13 end to end: the real ordering service and the real hub', () => {
  const clock = fakeClock(START);
  const location = systemIdGen.next();
  let db: Db;
  let service: FastifyInstance;
  let hub: Hub;
  const hubs: FastifyInstance[] = [];
  let staff: StaffFixture;
  let staffAuth: Record<string, string> = {};
  /** The hub's own integration key for its own AI routes (parity). */
  let hubAgentKey = '';
  const calls: WireCall[] = [];
  /** Every phone order the service stored, in order. */
  const made: StoredAiOrder[] = [];
  let aiStore: AiRelayStore;
  const verdicts: Verdict[] = [];
  let defaults = new Set<string>();
  const timings: number[] = [];

  const startHub = async (env: Record<string, string> = {}, aiLoop = true): Promise<Hub> => {
    const switches: WireSwitches = { dropResults: false };
    const clients = hubClients(() => service, switches, calls);
    const app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: SLUG,
        AI_ORDER_CREATES_PER_MINUTE: '1000',
        AI_ORDER_QUOTES_PER_MINUTE: '10000',
        ONLINE_ORDERING_URL: ORDERING_URL,
        ONLINE_ORDERING_KEY: HUB_KEY,
        AI_ORDERS_VIA_ORDERING_SERVICE: 'on',
        ...env,
      }),
      db,
      clock,
      outbox: { enabled: false },
      // Web-order passes are run by hand: each one is the hub's heartbeat and menu push.
      online: { client: clients.online, loop: false },
      aiRelay: {
        client: clients.relay,
        holdSeconds: HOLD_SECONDS,
        standbyMs: 100,
        ...(aiLoop ? {} : { loop: false }),
      },
    });
    hubs.push(app);
    await app.ready();
    return { app, switches };
  };
  /** One web-order pass of the hub: heartbeat (with its sweep at the service) and menu push. */
  const pass = async (h: Hub = hub) => {
    const intake = h.app.onlineIntake;
    if (intake === undefined) throw new Error('the hub has no online intake');
    return intake.runOnce();
  };

  // ---- The agent, at the ordering service --------------------------------------------
  const agent = (method: 'GET' | 'POST', url: string, payload?: unknown, headers = {}) =>
    service.inject({
      method,
      url,
      headers: { 'x-api-key': AGENT_KEY, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const agentQuote = (body: unknown) => agent('POST', '/v1/integrations/ai-orders/quote', body);
  const agentCreate = (
    body: Record<string, unknown> & { externalOrderId: string },
    key = body.externalOrderId,
  ) => agent('POST', '/v1/integrations/ai-orders', body, { 'idempotency-key': key });
  const agentStatus = () => agent('GET', '/v1/integrations/ai-orders/status');

  // ---- The same agent at the hub's own routes (parity) ---------------------------------
  const atHub = (method: 'GET' | 'POST', url: string, payload?: unknown, headers = {}) =>
    hub.app.inject({
      method,
      url,
      headers: { 'x-api-key': hubAgentKey, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  // ---- What the hub holds ----------------------------------------------------------------
  const staffGet = (url: string) => hub.app.inject({ method: 'GET', url, headers: staffAuth });
  const hubOrder = async (id: string) => {
    const res = await staffGet(`/v1/orders/${id}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<OrderSnapshot>();
  };
  const waitingDrafts = async () =>
    (await staffGet('/v1/orders?status=DRAFT&channel=AI_PHONE&limit=500'))
      .json<{ orders: { id: string }[] }>()
      .orders.map((o) => o.id);
  const ordersStored = async () =>
    Number(
      (
        await db
          .selectFrom('orders')
          .where('location_id', '=', location)
          .select((eb) => eb.fn.countAll().as('n'))
          .executeTakeFirstOrThrow()
      ).n,
    );
  /** Hub orders made for one call id (through the relay). */
  const hubOrdersFor = async (externalOrderId: string) =>
    (
      await db
        .selectFrom('ai_order_requests')
        .select('order_id')
        .where('location_id', '=', location)
        .where('external_order_id', '=', externalOrderId)
        .execute()
    ).map((r) => r.order_id);
  const madeFor = (externalOrderId: string) =>
    made.filter((o) => o.externalOrderId === externalOrderId);

  const breadsticks = (quantity = 1) => ({
    lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity }],
  });
  const pepperoni = () => ({
    lines: [
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        modifiers: [{ modifierId: 'pepperoni' }],
      },
    ],
  });
  const createBody = (externalOrderId: string, cart: object = pepperoni(), extra = {}) => ({
    externalOrderId,
    caller: { name: 'Dana', phone: '+1 831 555 0100' },
    fulfillment: { type: 'PICKUP' },
    cart,
    ...extra,
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_ai_relay_e2e'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: SLUG,
        name: "Cassidy's Pizza (e2e)",
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    // As packages/database/seed/dev.ts: save Cassidy's menu as the draft, publish exactly it.
    const menus = new MenuStore(db, clock, systemIdGen);
    const saved = await menus.saveDraft(location, cassidysMenu(location), { updatedBy: null });
    await menus.publish(location, { expectedRevision: saved.revision });
    const input = cassidysMenuInput(location);
    const byId = new Map(input.modifiers.map((m) => [m.id, m]));
    defaults = new Set(
      input.modifierGroups
        .flatMap((g) =>
          (g.defaultModifierIds ?? []).map((id) => byId.get(id)?.printLabel ?? byId.get(id)?.name),
        )
        .filter((label): label is string => label !== undefined),
    );
    hubAgentKey = (
      await new IntegrationKeyStore(db).create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Phone agent on the hub route (parity only)',
        scope: 'ai-orders',
        now: clock.now(),
      })
    ).key;

    const inner = memoryAiRelayStore();
    aiStore = {
      ...inner,
      createAiOrder: async (order) => {
        const answer = await inner.createAiOrder(order);
        if (answer.created) made.push(order);
        return answer;
      },
    };
    service = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      hubKey: HUB_KEY,
      agentKey: AGENT_KEY,
      aiStore,
      aiSettings: { createWaitMs: WAIT_MS, createsPerMinute: 1_000, quotesPerMinute: 10_000 },
    });
    await service.ready();
    hub = await startHub();
    staff = await seedStaff(db, hub.app, location, clock.now());
    staffAuth = staff.owner.headers;
  });

  afterAll(async () => {
    for (const app of hubs) await app.close();
    await service.close();
    await db.destroy();
  });

  it('the hub pushes its published menu and a heartbeat to the ordering service', async () => {
    const before = await agentStatus();
    expect(before.json()).toMatchObject({ status: 'NOT_READY', timeZone: 'UTC' });
    expect(await pass()).toMatchObject({ reached: true, menuPushed: true });
    const latest = await new MenuStore(db, clock, systemIdGen).getLatestPublished(location);
    const store = (await service.inject({ method: 'GET', url: '/v1/store' })).json<{
      accepting: boolean;
      menuVersionId: string | null;
    }>();
    expect(store).toMatchObject({ accepting: true, menuVersionId: latest?.id });
    // The hub really holds a pull open at the ordering service.
    expect(
      await until(() => calls.some((c) => c.path === '/v1/hub/ai-orders' && c.method === 'GET')),
    ).toBe(true);
  });

  it('the wire: a pull is really held by the ordering service, and let go when the hub hangs up', async () => {
    const fetch = injectFetch(() => service, { dropResults: false });
    const pull = (hold: number, signal?: AbortSignal) =>
      fetch(`${ORDERING_URL}/v1/hub/ai-orders?hold=${String(hold)}`, {
        headers: { authorization: `Bearer ${HUB_KEY}` },
        ...(signal === undefined ? {} : { signal }),
      });
    // Held: an empty answer only after the hold.
    let started = performance.now();
    expect((await pull(1)).status).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(900);
    // Three more held requests: with the hub's own, the four the service holds at most.
    const hangUp = new AbortController();
    const held = Array.from({ length: 3 }, () =>
      pull(3, hangUp.signal).then(
        () => 'answered',
        () => 'aborted',
      ),
    );
    await sleep(100);
    // A fifth is answered at once: the service counts what it holds.
    started = performance.now();
    expect((await pull(1)).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(500);
    // The caller hangs up on the three.
    hangUp.abort();
    expect(await Promise.all(held)).toEqual(['aborted', 'aborted', 'aborted']);
    await sleep(50);
    // Were they let go? Then this one is held again; if not, the service answers it at once.
    started = performance.now();
    expect((await pull(1)).status).toBe(200);
    const heldMs = performance.now() - started;
    expect(heldMs, 'a hung-up pull still counts as held at the service').toBeGreaterThanOrEqual(
      900,
    );
  });

  it('the complete path: menu schema, status, quote, create; the hub holds an AI_PHONE draft for staff', async () => {
    const schema = await agent('GET', '/v1/integrations/ai/menu-schema');
    expect(schema.statusCode).toBe(200);
    const status = await agentStatus();
    expect(status.json()).toMatchObject({ status: 'OPEN', acceptingOrders: true });
    const cart = pepperoni();
    const quote = await agentQuote({ fulfillment: { type: 'PICKUP' }, cart });
    expect(quote.statusCode, quote.body).toBe(200);
    const quoted = QuoteResultSchema.parse(quote.json());
    if (!quoted.ok) throw new Error('the test cart must price');

    const printsBefore = await db
      .selectFrom('print_jobs')
      .select('id')
      .where('location_id', '=', location)
      .execute();
    const res = await agentCreate(
      createBody('e2e-path-1', cart, { fulfillment: { type: 'PICKUP', note: 'ring the bell' } }),
    );
    expect(res.statusCode, res.body).toBe(201);
    const placed = AiOrderResponseSchema.parse(res.json());
    expect(placed.status).toBe('WAITING_FOR_STAFF');
    expect(placed.quote.ok && placed.quote.totalCents).toBe(quoted.totalCents);

    const stored = await hubOrder(placed.orderId);
    expect(placed.orderId).toBe(stored.id);
    expect(placed.externalOrderId).toBe('e2e-path-1');
    expect(placed.revision).toBe(stored.revision);
    expect(placed.menuVersionId).toBe(stored.menuVersionId);
    expect(stored.quote.ok && stored.quote.totalCents).toBe(quoted.totalCents);
    expect(stored).toMatchObject({
      channel: 'AI_PHONE',
      fulfillmentStatus: 'DRAFT',
      createdBy: AI_RELAY_ACTOR,
    });
    expect(stored.fulfillment.note).toBe('AI phone order for Dana · ring the bell');
    // The relay's order and the hub's are one id.
    expect(madeFor('e2e-path-1').map((o) => o.id)).toEqual([placed.orderId]);
    expect(await waitingDrafts()).toContain(placed.orderId);
    const card = await staffGet(`/v1/orders/${placed.orderId}/ai-request`);
    expect(card.statusCode, card.body).toBe(200);
    expect(AiOrderRequestViewSchema.parse(card.json())).toMatchObject({
      externalOrderId: 'e2e-path-1',
      callerName: 'Dana',
      callerPhone: '+18315550100',
    });
    // Nothing went to the kitchen: no print job, no production ticket, still a draft.
    const printsAfter = await db
      .selectFrom('print_jobs')
      .select('id')
      .where('location_id', '=', location)
      .execute();
    expect(printsAfter.length).toBe(printsBefore.length);
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', placed.orderId)
        .execute(),
    ).toEqual([]);
  });

  // ---- Parity: the same request to the hub's own route and to the ordering service ------

  /** Quote bodies: every quote and create step of every scenario, plus the refusals below. */
  const parityQuotes = (): { name: string; body: unknown }[] => {
    const seen = new Set<string>();
    const out: { name: string; body: unknown }[] = [];
    const add = (name: string, body: unknown) => {
      const key = JSON.stringify(body);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name, body });
    };
    for (const s of ALL)
      s.steps.forEach((step, i) => {
        if (step.do !== 'quote' && step.do !== 'create') return;
        add(`${s.id}#${String(i)}`, {
          fulfillment: step.fulfillment ?? { type: 'PICKUP' },
          cart: { lines: step.lines, ...step.cartExtra },
        });
      });
    add('too-large-items', { fulfillment: { type: 'PICKUP' }, cart: breadsticks(31) });
    add('too-large-total', {
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'pizza_cheese', variantId: 'xlarge', quantity: 20, modifiers: [] }],
      },
    });
    add('note-too-long', {
      fulfillment: { type: 'PICKUP', note: 'x'.repeat(490) },
      cart: breadsticks(),
    });
    add('empty-cart', { fulfillment: { type: 'PICKUP' }, cart: { lines: [] } });
    add('no-cart', { fulfillment: { type: 'PICKUP' } });
    add('price-field', {
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [{ itemId: 'breadsticks', variantId: 'regular', priceCents: 1 }] },
    });
    add('coupon', {
      fulfillment: { type: 'PICKUP' },
      cart: { ...breadsticks(), couponCodes: ['LG2OFF'] },
    });
    add('scheduled', {
      fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-12T04:00:00.000Z' },
      cart: breadsticks(),
    });
    return out;
  };
  const quoteDiffs: string[] = [];

  it('PARITY: every quote body answers the same at the hub and at the ordering service', async () => {
    const bodies = parityQuotes();
    expect(bodies.length).toBeGreaterThanOrEqual(30);
    // The kinds the card asks for are all in.
    const kinds = new Set(ALL.map((s) => s.kind));
    for (const k of [
      'common',
      'toppings',
      'halves',
      'sides',
      'ambiguous',
      'coupons',
      'fulfillment',
      'price-tricks',
    ])
      expect(kinds.has(k as Scenario['kind'])).toBe(true);
    const kindsOfAnswer = new Map<string, number>();
    for (const { name, body } of bodies) {
      const a = comparable(await atHub('POST', '/v1/integrations/ai-orders/quote', body));
      const b = comparable(await agentQuote(body));
      const what = isRecord(a.body)
        ? `${String(a.status)} ${typeof a.body['ok'] === 'boolean' ? String(a.body['ok']) : String((a.body['error'] as { code?: string } | undefined)?.code)}`
        : String(a.status);
      kindsOfAnswer.set(what, (kindsOfAnswer.get(what) ?? 0) + 1);
      try {
        expect(b).toEqual(a);
      } catch {
        quoteDiffs.push(
          `${name}: hub ${JSON.stringify(a).slice(0, 300)} | service ${JSON.stringify(b).slice(0, 300)}`,
        );
      }
    }
    console.info(
      `[M7-T13 e2e] quote parity: ${String(bodies.length)} bodies, ${String(bodies.length - quoteDiffs.length)} equal (${[...kindsOfAnswer].map(([k, n]) => `${k}: ${String(n)}`).join(', ')})`,
    );
    // Both sides really answered: priced carts, clarifications and refusals are all in.
    expect(kindsOfAnswer.get('200 true') ?? 0).toBeGreaterThanOrEqual(30);
    expect(kindsOfAnswer.get('200 false') ?? 0).toBeGreaterThanOrEqual(5);
    expect(quoteDiffs).toEqual([]);
  });

  it('PARITY: refused creates answer the same at the hub and at the ordering service, and store nothing', async () => {
    const before = await ordersStored();
    const madeBefore = made.length;
    const cases: { name: string; body: Record<string, unknown>; key?: string | null }[] = [];
    for (const s of ALL) {
      if (s.expect.kind === 'order') continue;
      const step = s.steps[0];
      if (step?.do !== 'create' || s.steps.length !== 1) continue;
      cases.push({
        name: s.id,
        body: {
          externalOrderId: `parity-${s.id}`,
          caller: { name: 'Harness' },
          fulfillment: step.fulfillment ?? { type: 'PICKUP' },
          cart: { lines: step.lines, ...step.cartExtra },
        },
      });
    }
    cases.push(
      { name: 'too-large', body: createBody('parity-too-large', breadsticks(31)) },
      {
        name: 'note-too-long',
        body: createBody('parity-note', breadsticks(), {
          fulfillment: { type: 'PICKUP', note: 'x'.repeat(480) },
        }),
      },
      { name: 'empty-cart', body: createBody('parity-empty', { lines: [] }) },
      {
        name: 'id-mismatch',
        body: createBody('parity-mismatch', breadsticks()),
        key: 'another-id',
      },
      { name: 'no-key', body: createBody('parity-no-key', breadsticks()), key: null },
      { name: 'bad-key', body: createBody('parity-bad-key', breadsticks()), key: 'has space' },
    );
    const diffs: string[] = [];
    const codes = new Map<string, number>();
    for (const c of cases) {
      const key = c.key === undefined ? String(c.body['externalOrderId']) : c.key;
      const headers = key === null ? {} : { 'idempotency-key': key };
      const a = comparable(await atHub('POST', '/v1/integrations/ai-orders', c.body, headers));
      const b = comparable(await agent('POST', '/v1/integrations/ai-orders', c.body, headers));
      expect(a.status, `${c.name} must be refused at the hub`).toBeGreaterThanOrEqual(400);
      const code = isRecord(a.body) ? (a.body['error'] as { code?: string } | undefined)?.code : '';
      codes.set(
        `${String(a.status)} ${String(code)}`,
        (codes.get(`${String(a.status)} ${String(code)}`) ?? 0) + 1,
      );
      try {
        expect(b).toEqual(a);
      } catch {
        diffs.push(
          `${c.name}: hub ${JSON.stringify(a).slice(0, 400)} | service ${JSON.stringify(b).slice(0, 400)}`,
        );
      }
    }
    console.info(
      `[M7-T13 e2e] refused-create parity: ${String(cases.length)} creates, ${String(cases.length - diffs.length)} equal (${[...codes].map(([k, n]) => `${k}: ${String(n)}`).join(', ')})`,
    );
    expect(await ordersStored()).toBe(before);
    expect(made.length).toBe(madeBefore);
    expect(diffs).toEqual([]);
  });

  it('PARITY: the menu schema (body and ETag) and the status answer the same', async () => {
    const a = await hub.app.inject({ method: 'GET', url: '/v1/integrations/ai/menu-schema' });
    const b = await agent('GET', '/v1/integrations/ai/menu-schema');
    expect(b.statusCode).toBe(a.statusCode);
    expect(b.json()).toEqual(a.json());
    expect(b.headers.etag).toBe(a.headers.etag);
    // Each side's tag is honoured by the other.
    const etag = String(a.headers.etag);
    expect(
      (await agent('GET', '/v1/integrations/ai/menu-schema', undefined, { 'if-none-match': etag }))
        .statusCode,
    ).toBe(304);
    const s1 = comparable(await atHub('GET', '/v1/integrations/ai-orders/status'));
    const s2 = comparable(await agentStatus());
    expect(s2).toEqual(s1);
  });

  // ---- The M7-T10 calls through the real pair ---------------------------------------------

  async function play(s: Scenario): Promise<CallEnd> {
    const callId = `e2e-${s.id}`;
    let last = { status: 0, body: '' };
    let orderId: string | undefined;
    for (const step of s.steps) {
      if (step.do !== 'quote' && step.do !== 'create') throw new Error(`${s.id}: not relayed`);
      const body = {
        fulfillment: step.fulfillment ?? { type: 'PICKUP' },
        cart: { lines: step.lines, ...step.cartExtra },
      };
      const res =
        step.do === 'quote'
          ? await agentQuote(body)
          : await agentCreate({ externalOrderId: callId, caller: { name: 'Harness' }, ...body });
      last = { status: res.statusCode, body: res.body };
      if (step.do === 'create' && res.statusCode === 201) {
        const placed = AiOrderResponseSchema.parse(res.json());
        expect(placed.status).toBe('WAITING_FOR_STAFF');
        orderId = placed.orderId;
      }
      if (last.status >= 300) break;
    }
    return { last, orderId };
  }

  it('relays every scripted call of quotes and creates; revise and cancel calls are skipped by rule', () => {
    expect(RUN.length + ALL.filter(skipped).length).toBe(ALL.length);
    expect(RUN.length).toBeGreaterThanOrEqual(90);
  });

  it.each(RUN.map((s) => [s.id, s] as const))('call %s', async (_id, s) => {
    const verdict = await judgeCall(s, () => play(s), {
      defaults,
      ordersStored,
      order: async (id) => {
        const order = await hubOrder(id);
        expect(order.createdBy).toEqual(AI_RELAY_ACTOR);
        return order;
      },
      // The caller is read the ordering service's quote.
      quote: async (lines) =>
        QuoteResultSchema.parse(
          (await agentQuote({ fulfillment: { type: 'PICKUP' }, cart: { lines } })).json(),
        ),
    });
    verdicts.push(verdict);
    expect(verdict, `"${s.says}"`).toMatchObject({ correct: true });
  });

  it('every relayed call correct, none silent wrong', () => {
    const correct = verdicts.filter((v) => v.correct).length;
    const silent = verdicts.filter((v) => v.silentWrong).length;
    console.info(
      `[M7-T13 e2e] ${String(correct)}/${String(verdicts.length)} correct, ${String(silent)} silent wrong (${String(ALL.length - RUN.length)} skipped)` +
        verdicts
          .filter((v) => !v.correct)
          .map((v) => `\n  x ${v.id}: ${v.why}`)
          .join(''),
    );
    expect(verdicts).toHaveLength(RUN.length);
    expect(verdicts.filter((v) => !v.correct).map((v) => v.id)).toEqual([]);
    expect(silent).toBe(0);
  });

  // ---- Idempotency through the pair ---------------------------------------------------------

  it('the same create twice answers the same order and the hub holds one', async () => {
    const body = createBody('e2e-idem-1');
    const first = await agentCreate(body);
    expect(first.statusCode, first.body).toBe(201);
    const again = await agentCreate(body);
    expect(again.statusCode).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(await hubOrdersFor('e2e-idem-1')).toHaveLength(1);
    expect(madeFor('e2e-idem-1')).toHaveLength(1);

    const changed = await agentCreate(createBody('e2e-idem-1', breadsticks()));
    expect(changed.statusCode).toBe(422);
    expect(errorOf(changed).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await hubOrdersFor('e2e-idem-1')).toHaveLength(1);
    expect(madeFor('e2e-idem-1')).toHaveLength(1);
  });

  it('two copies of one create arriving together make one order', async () => {
    const body = createBody('e2e-idem-twin');
    const [a, b] = await Promise.all([agentCreate(body), agentCreate(body)]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(b.json<{ orderId: string }>().orderId).toBe(a.json<{ orderId: string }>().orderId);
    expect(await hubOrdersFor('e2e-idem-twin')).toHaveLength(1);
  });

  it('a cart that cannot be priced is refused with clarifications; the corrected cart under the same id succeeds', async () => {
    const before = await ordersStored();
    const wrong = await agentCreate(
      createBody('e2e-idem-fix', { lines: [{ itemId: 'bread_sticks', variantId: 'regular' }] }),
    );
    expect(wrong.statusCode, wrong.body).toBe(422);
    const error = errorOf(wrong);
    expect(error.code).toBe('ORDER_NOT_PRICEABLE');
    expect(error.details).toMatchObject({
      clarifications: [expect.objectContaining({ code: 'ITEM_UNKNOWN' }) as unknown],
    });
    expect(await ordersStored()).toBe(before);
    const right = await agentCreate(createBody('e2e-idem-fix', breadsticks()));
    expect(right.statusCode, right.body).toBe(201);
    expect(await hubOrdersFor('e2e-idem-fix')).toHaveLength(1);
    expect(await ordersStored()).toBe(before + 1);
  });

  // ---- Time --------------------------------------------------------------------------------

  it('answers an agent create through the real pair in well under 2 s (20 creates)', async () => {
    for (let i = 0; i < 20; i++) {
      const started = performance.now();
      const res = await agentCreate(createBody(`e2e-time-${String(i)}`, breadsticks(1 + (i % 3))));
      timings.push(performance.now() - started);
      expect(res.statusCode, res.body).toBe(201);
    }
    const sorted = [...timings].sort((x, y) => x - y);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const worst = sorted.at(-1) ?? 0;
    console.info(
      `[M7-T13 e2e] agent create to answer: ${String(sorted.length)} creates, median ${median.toFixed(0)} ms, worst ${worst.toFixed(0)} ms`,
    );
    expect(worst).toBeLessThan(2_000);
  });

  // ---- Failure paths ------------------------------------------------------------------------

  it('the hub not taking phone orders: 409 AI_ORDER_NOT_PLACED after the wait, and nothing made when it starts again', async () => {
    const intake = hub.app.aiRelayIntake;
    if (intake === undefined) throw new Error('no relay intake');
    await intake.stop();
    const before = await ordersStored();
    const started = performance.now();
    const res = await agentCreate(createBody('e2e-stopped', breadsticks()));
    const took = performance.now() - started;
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res).code).toBe('AI_ORDER_NOT_PLACED');
    expect(took).toBeGreaterThanOrEqual(WAIT_MS - 50);
    const [order] = madeFor('e2e-stopped');
    expect((await aiStore.aiOrder(order?.id ?? ''))?.status).toBe('WITHDRAWN');

    intake.start();
    // Long enough for the restarted loop to pull (and rescan) more than once.
    const pullsBefore = calls.filter((c) => c.path === '/v1/hub/ai-orders').length;
    expect(
      await until(() => calls.filter((c) => c.path === '/v1/hub/ai-orders').length > pullsBefore),
    ).toBe(true);
    await sleep(500);
    expect(await hubOrdersFor('e2e-stopped')).toEqual([]);
    expect(await ordersStored()).toBe(before);
    expect(
      (
        await db
          .selectFrom('orders')
          .select('id')
          .where('id', '=', order?.id ?? '')
          .execute()
      ).length,
    ).toBe(0);
    // And the shop takes the next one normally.
    const next = await agentCreate(createBody('e2e-after-stop', breadsticks()));
    expect(next.statusCode, next.body).toBe(201);
  });

  it('the hub silent past the service limit: status NOT_READY, quote and create 503 AI_STORE_OFFLINE, nothing stored', async () => {
    clock.advance(61_000);
    const madeBefore = made.length;
    const before = await ordersStored();
    expect((await agentStatus()).json()).toMatchObject({
      status: 'NOT_READY',
      acceptingOrders: false,
      retryAfterSeconds: 60,
    });
    const q = await agentQuote({ fulfillment: { type: 'PICKUP' }, cart: breadsticks() });
    expect(q.statusCode).toBe(503);
    expect(errorOf(q).code).toBe('AI_STORE_OFFLINE');
    const c = await agentCreate(createBody('e2e-silent', breadsticks()));
    expect(c.statusCode).toBe(503);
    expect(errorOf(c).code).toBe('AI_STORE_OFFLINE');
    expect(made.length).toBe(madeBefore);
    expect(await ordersStored()).toBe(before);
    // The hub's next heartbeat opens it again.
    await pass();
    expect((await agentStatus()).json()).toMatchObject({ status: 'OPEN' });
  });

  it('the shop pausing online orders: status NOT_READY, quote and create 503 AI_STORE_OFFLINE, nothing stored', async () => {
    const pause = (paused: boolean) =>
      hub.app.inject({
        method: 'PUT',
        url: '/v1/online-ordering',
        headers: staffAuth,
        payload: { paused },
      });
    expect((await pause(true)).statusCode).toBe(200);
    await pass();
    const madeBefore = made.length;
    expect((await agentStatus()).json()).toMatchObject({ status: 'NOT_READY' });
    const q = await agentQuote({ fulfillment: { type: 'PICKUP' }, cart: breadsticks() });
    expect(errorOf(q).code).toBe('AI_STORE_OFFLINE');
    const c = await agentCreate(createBody('e2e-paused', breadsticks()));
    expect(c.statusCode).toBe(503);
    expect(errorOf(c).code).toBe('AI_STORE_OFFLINE');
    expect(made.length).toBe(madeBefore);
    // The hub's own route still answers OPEN: the pause is the website's (see the report).
    expect((await atHub('GET', '/v1/integrations/ai-orders/status')).json()).toMatchObject({
      status: 'OPEN',
    });
    expect((await pause(false)).statusCode).toBe(200);
    await pass();
    expect((await agentStatus()).json()).toMatchObject({ status: 'OPEN' });
  });

  it('ONLINE_ORDERING=paused pauses web orders only (AI_ORDERS.md, "The hub\'s side"): phone orders still open', async () => {
    // A hub process started with the web storefront paused by configuration.
    const paused = await startHub({ ONLINE_ORDERING: 'paused' }, false);
    try {
      await pass(paused);
      const status = (await agentStatus()).json<{ status: string }>();
      // Spec: "`ONLINE_ORDERING=paused` pauses web orders only." The heartbeat carries one
      // `accepting` for both, so the service stops phone orders too.
      expect(status.status, 'a web-only pause must not stop phone orders').toBe('OPEN');
    } finally {
      await paused.app.close();
      await pass();
    }
    expect((await agentStatus()).json()).toMatchObject({ status: 'OPEN' });
  });

  it("PARITY: a create the service takes and the hub refuses answers what the hub's own route answers", async () => {
    const at = (minutes: number) => new Date(clock.nowMs() + minutes * 60_000).toISOString();
    const wings = { lines: [{ itemId: 'wings_5', variantId: 'regular', quantity: 1 }] };
    const sellOut = async (available: boolean) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/v1/menu/items/wings_5/availability',
        headers: {
          ...staffAuth,
          'idempotency-key': `e2e-86-${String(available)}-${systemIdGen.next()}`,
        },
        payload: { available },
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const cases: {
      name: string;
      fulfillment: object;
      cart: object;
      before?: () => Promise<void>;
    }[] = [
      {
        name: 'scheduled-in-2h',
        fulfillment: { type: 'PICKUP', scheduledAt: at(120) },
        cart: breadsticks(),
      },
      // 22:30 in the shop: after Wednesday's last order (21:50), judged at "now" by both.
      {
        name: 'scheduled-after-last-order',
        fulfillment: { type: 'PICKUP', scheduledAt: at(210) },
        cart: breadsticks(),
      },
      {
        name: 'scheduled-in-the-past',
        fulfillment: { type: 'PICKUP', scheduledAt: at(-60) },
        cart: breadsticks(),
      },
      // 86'd at the hub; the service has not had the hub's next pass yet.
      {
        name: 'item-86d-not-pushed',
        fulfillment: { type: 'PICKUP' },
        cart: wings,
        before: () => sellOut(false),
      },
    ];
    const diffs: string[] = [];
    const seen: string[] = [];
    const summary = (res: LightMyRequestResponse) => {
      const c = comparable(res);
      if (res.statusCode < 300) {
        const o = AiOrderResponseSchema.parse(res.json());
        return {
          status: c.status,
          orderStatus: o.status,
          total: o.quote.ok ? o.quote.totalCents : null,
        };
      }
      return c;
    };
    try {
      for (const c of cases) {
        await c.before?.();
        const drafts = await waitingDrafts();
        const body = (id: string) => ({
          externalOrderId: id,
          caller: { name: 'Dana' },
          fulfillment: c.fulfillment,
          cart: c.cart,
        });
        const route = await atHub('POST', '/v1/integrations/ai-orders', body(`hub-${c.name}`), {
          'idempotency-key': `hub-${c.name}`,
        });
        const relayed = await agentCreate(body(`relay-${c.name}`));
        const a = summary(route);
        const b = summary(relayed);
        const brief = (s: { status: number; body?: unknown; orderStatus?: string }) =>
          `${String(s.status)} ${s.orderStatus ?? (s.body as { error?: { code?: string } } | undefined)?.error?.code ?? ''}`;
        seen.push(`${c.name}: hub route ${brief(a)}, through the service ${brief(b)}`);
        if (relayed.statusCode >= 300) {
          // A refusal leaves nothing waiting for staff.
          const after = (await waitingDrafts()).filter((id) => !drafts.includes(id));
          expect(after.length, c.name).toBe(route.statusCode < 300 ? 1 : 0);
        }
        try {
          expect(b).toEqual(a);
        } catch {
          diffs.push(
            `${c.name}: hub route ${JSON.stringify(a).slice(0, 500)} | through the service ${JSON.stringify(b).slice(0, 500)}`,
          );
        }
      }
    } finally {
      await sellOut(true);
      await pass();
    }
    console.info(
      `[M7-T13 e2e] hub-refused creates: ${String(cases.length)} cases, ${String(diffs.length)} differ${seen.map((d) => `\n  ${d}`).join('')}${diffs.map((d) => `\n  DIFF ${d}`).join('')}`,
    );
    expect(diffs).toEqual([]);
  });

  it("the hub's total differs from the service's: 409 AI_ORDER_PRICE_CHANGED, no waiting draft; after the menu reaches the service the same cart succeeds at the new price", async () => {
    const cart = breadsticks(2);
    const oldQuote = QuoteResultSchema.parse(
      (await agentQuote({ fulfillment: { type: 'PICKUP' }, cart })).json(),
    );
    if (!oldQuote.ok) throw new Error('must price');
    // The shop publishes a new price; the ordering service still has the old menu (no pass).
    const menus = new MenuStore(db, clock, systemIdGen);
    const draft = await menus.getDraft(location);
    const doc = cassidysMenu(location);
    const item = doc.items.find((i) => i.id === 'breadsticks');
    const variant = item?.variants[0];
    if (variant === undefined) throw new Error('breadsticks missing');
    variant.priceCents += 100;
    const saved = await menus.saveDraft(location, doc, {
      ...(draft === undefined ? {} : { expectedRevision: draft.revision }),
      updatedBy: null,
    });
    const v2 = await menus.publish(location, { expectedRevision: saved.revision });
    const drafts = await waitingDrafts();

    const refused = await agentCreate(createBody('e2e-price', cart));
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused).code).toBe('AI_ORDER_PRICE_CHANGED');
    const [taken] = await hubOrdersFor('e2e-price');
    expect(taken).toBeDefined();
    expect((await hubOrder(taken ?? '')).fulfillmentStatus).toBe('CANCELLED');
    expect(await waitingDrafts()).toEqual(drafts);

    // The hub's next pass pushes the new menu.
    expect(await pass()).toMatchObject({ menuPushed: true });
    const newQuote = QuoteResultSchema.parse(
      (await agentQuote({ fulfillment: { type: 'PICKUP' }, cart })).json(),
    );
    if (!newQuote.ok) throw new Error('must price');
    expect(newQuote.totalCents).toBeGreaterThan(oldQuote.totalCents);
    expect(newQuote.menuVersionId).toBe(v2.id);
    const ok = await agentCreate(createBody('e2e-price', cart));
    expect(ok.statusCode, ok.body).toBe(201);
    const placed = AiOrderResponseSchema.parse(ok.json());
    expect(placed.quote.ok && placed.quote.totalCents).toBe(newQuote.totalCents);
    expect(placed.menuVersionId).toBe(v2.id);
    expect((await hubOrder(placed.orderId)).fulfillmentStatus).toBe('DRAFT');
    expect(await hubOrdersFor('e2e-price')).toHaveLength(2);
  });

  it('the hub restarted between its create and its result: 504 AI_ORDER_UNCONFIRMED, the new hub re-sends, the retry answers the placed order', async () => {
    hub.switches.dropResults = true;
    const body = createBody('e2e-restart', breadsticks(3));
    const first = await agentCreate(body);
    expect(first.statusCode, first.body).toBe(504);
    expect(errorOf(first).code).toBe('AI_ORDER_UNCONFIRMED');
    const ids = await hubOrdersFor('e2e-restart');
    expect(ids).toHaveLength(1);
    const id = ids[0] ?? '';
    expect((await hubOrder(id)).fulfillmentStatus).toBe('DRAFT');
    expect((await aiStore.aiOrder(id))?.status).toBe('CLAIMED');

    await hub.app.close();
    hub = await startHub();
    const retry = await agentCreate(body);
    expect(retry.statusCode, retry.body).toBe(201);
    const placed = AiOrderResponseSchema.parse(retry.json());
    expect(placed.orderId).toBe(id);
    expect(placed.status).toBe('WAITING_FOR_STAFF');
    expect(await hubOrdersFor('e2e-restart')).toEqual([id]);
    expect(madeFor('e2e-restart')).toHaveLength(1);
    expect((await db.selectFrom('orders').select('id').where('id', '=', id).execute()).length).toBe(
      1,
    );
  });

  it("the caller's name and phone leave the ordering service after the order closes and its sweep runs; the hub keeps them on the caller card", async () => {
    const [order] = madeFor('e2e-path-1');
    const id = order?.id ?? '';
    expect((await aiStore.aiOrder(id))?.callerName).toBe('Dana');
    clock.advance(24 * 60 * 60_000 + 60_000);
    // The hub's heartbeat is the service's sweep.
    expect(await pass()).toMatchObject({ reached: true });
    expect(await aiStore.aiOrder(id)).toBeUndefined();
    // Staff sign in again (a day went by) and the caller card still has them.
    const login = await loginWithPin(
      hub.app,
      staff.deviceToken,
      PINS.owner,
      staff.owner.employeeId,
    );
    staffAuth = staffHeaders(login.token, staff.deviceToken);
    const card = await staffGet(`/v1/orders/${id}/ai-request`);
    expect(card.statusCode, card.body).toBe(200);
    expect(card.json()).toMatchObject({ callerName: 'Dana', callerPhone: '+18315550100' });
  });
});
