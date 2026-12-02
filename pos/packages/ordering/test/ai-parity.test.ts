import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  AiMenuSchemaSchema,
  AiOrderQuoteRequestSchema,
  AiStoreStatusSchema,
  PricingContextSchema,
  type MenuDocument,
} from '@cassidys/contracts';
import { buildAiMenu, clarifyForAgent, price, storeMessage, storeStatus } from '@cassidys/pricing';
import { cassidysMenu, fakeClock } from '@cassidys/testing';
import { buildOrderingApp, memoryOrderingStore, menuChecksum } from '../src/index';

/**
 * M7-T13 (ADR-0018): for the same menu and the same request, the ordering service answers
 * the agent exactly as the hub's own AI routes do. Expected values come from the same pure
 * functions the hub calls, and from real hub answers recorded by the phone repository
 * (tests/fixtures/hub, recorded against a development hub seeded with `cassidysMenu`).
 */
const HUB_KEY = ['hub-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const AGENT_KEY = ['agent-key-for-tests', '0123456789abcdef'].join('-'); // secret-scan: allow
const agent = { 'x-api-key': AGENT_KEY };
const hub = { authorization: `Bearer ${HUB_KEY}` };

const TIME_ZONE = 'America/Los_Angeles';
const FIXTURES = '/home/user/cassidys-phone-ordering/tests/fixtures/hub';
/**
 * The development hub the fixtures were recorded on: its seed (the location) and its first
 * publish (the version and when). Read from the recorded menu itself, so a new recording
 * never needs this file edited (2026-11-23: a re-recording on a freshly seeded hub failed
 * eight cases on these three values alone). Without the recordings: the first recording's.
 */
const RECORDED_HUB = existsSync(join(FIXTURES, 'menu_schema.json'))
  ? (
      JSON.parse(readFileSync(join(FIXTURES, 'menu_schema.json'), 'utf8')) as {
        body: { locationId: string; menuVersionId: string; publishedAt: string };
      }
    ).body
  : {
      locationId: '01a1e215-2f77-74e7-938b-a2f205b29536',
      menuVersionId: '01a1e215-2fd4-7391-a897-5d3bbc6d7a90',
      publishedAt: '2026-11-16T02:00:01.748Z',
    };
const LOCATION = RECORDED_HUB.locationId;
const VERSION_ID = RECORDED_HUB.menuVersionId;
const PUBLISHED_AT = RECORDED_HUB.publishedAt;
/**
 * When the fixtures were recorded: the hub's own clock in the recorded status answer, so a
 * new recording never needs this file edited. Without the recordings (CI, another PC): a
 * Sunday evening in the shop, before last orders.
 */
const RECORDED_AT = existsSync(join(FIXTURES, 'status_open.json'))
  ? (
      JSON.parse(readFileSync(join(FIXTURES, 'status_open.json'), 'utf8')) as {
        body: { now: string };
      }
    ).body.now
  : '2026-11-16T02:01:19.645Z';
/** A Sunday at 6:01 pm in the shop, for the cases that are about a Sunday evening. */
const SUNDAY_EVENING = '2026-11-16T02:01:19.645Z';

interface Fixture {
  status: number;
  headers: Record<string, string>;
  request: {
    method: string;
    path: string;
    body?: unknown;
    idempotency_key?: string;
  };
  body: unknown;
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Fixture;
/** Neither side's request id is the other's. */
const withoutRequestId = (body: unknown): unknown => {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  if (error === undefined) return body;
  const { requestId: _id, ...rest } = error;
  return { error: rest };
};

describe('the AI relay answers as the hub does (M7-T13)', () => {
  let app: FastifyInstance;
  const clock = fakeClock(RECORDED_AT);
  let document: MenuDocument = cassidysMenu(LOCATION);

  const push = async (doc: MenuDocument, versionId = VERSION_ID, version = 1) => {
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId,
        version,
        publishedAt: PUBLISHED_AT,
        storeName: "Cassidy's Pizza",
        phone: null,
        timeZone: TIME_ZONE,
        document: doc,
      },
    });
    expect(res.statusCode).toBe(200);
  };
  const beat = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    expect(res.statusCode).toBe(200);
  };
  const ask = (method: 'GET' | 'POST', url: string, payload?: unknown, extra = {}) =>
    app.inject({
      method,
      url: `/v1${url}`,
      headers: { ...agent, ...extra },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const ctx = (at = clock.nowIso()) =>
    PricingContextSchema.parse({
      locationId: LOCATION,
      at,
      channel: 'AI_PHONE',
      fulfillmentType: 'PICKUP',
      timeZone: TIME_ZONE,
    });

  beforeEach(async () => {
    clock.set(RECORDED_AT);
    document = cassidysMenu(LOCATION);
    app = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      hubKey: HUB_KEY,
      agentKey: AGENT_KEY,
      aiSettings: { createWaitMs: 200 },
    });
    await push(document);
    await beat();
  });
  afterEach(async () => {
    await app.close();
  });

  it('gives the menu schema the hub builds, with the hub`s tag and 304', async () => {
    const res = await ask('GET', '/integrations/ai/menu-schema');
    expect(res.statusCode).toBe(200);
    const expected = buildAiMenu(document, {
      menuVersionId: VERSION_ID,
      version: 1,
      publishedAt: PUBLISHED_AT,
    });
    expect(AiMenuSchemaSchema.parse(res.json())).toEqual(expected);
    const etag = `"ai-menu-v1-${VERSION_ID}-${menuChecksum(document)}"`;
    expect(res.headers.etag).toBe(etag);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
      const again = await ask('GET', '/integrations/ai/menu-schema', undefined, {
        'if-none-match': header,
      });
      expect(again.statusCode).toBe(304);
      expect(again.body).toBe('');
    }
    expect(
      (await ask('GET', '/integrations/ai/menu-schema', undefined, { 'if-none-match': '"old"' }))
        .statusCode,
    ).toBe(200);
    // A republished menu (same document, new version id) gets a new tag.
    await push(document, '01a1e215-2fd4-7391-a897-5d3bbc6d7a91', 2);
    const next = await ask('GET', '/integrations/ai/menu-schema', undefined, {
      'if-none-match': etag,
    });
    expect(next.statusCode).toBe(200);
    expect(next.headers.etag).not.toBe(etag);
  });

  it('answers 503 MENU_NOT_PUBLISHED for the schema before any menu', async () => {
    const bare = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      hubKey: HUB_KEY,
      agentKey: AGENT_KEY,
    });
    const res = await bare.inject({
      method: 'GET',
      url: '/v1/integrations/ai/menu-schema',
      headers: agent,
    });
    expect(res.statusCode).toBe(503);
    expect(withoutRequestId(res.json())).toEqual({
      error: {
        code: 'MENU_NOT_PUBLISHED',
        message: 'No menu has been published for this location yet',
        retryable: true,
      },
    });
    await bare.close();
  });

  it('says open, and closed with the next opening, as storeStatus does', async () => {
    const open = await ask('GET', '/integrations/ai-orders/status');
    expect(open.statusCode).toBe(200);
    // The shop's menu has its hours since Q-27 (2026-11-23): open comes with a closing time.
    const now = storeStatus(document.hours, RECORDED_AT, TIME_ZONE, {
      lastOrder: document.lastOrder,
    });
    expect(now).toMatchObject({ open: true, hoursKnown: true });
    expect(now.closesAt).toMatch(/^2[23]:00$/);
    expect(AiStoreStatusSchema.parse(open.json())).toEqual({
      now: RECORDED_AT,
      timeZone: TIME_ZONE,
      status: 'OPEN',
      acceptingOrders: true,
      closesAt: now.closesAt,
      message: storeMessage(now),
    });

    // Hours: Sunday 6 pm in the shop is after Sunday's close; Monday opens at 11. Its own
    // moment, not the recording's: a recording made on another day must not change this.
    const withHours = cassidysMenu(LOCATION);
    withHours.hours = {
      SUN: [{ open: '11:00', close: '17:00' }],
      MON: [{ open: '11:00', close: '21:00' }],
    };
    await push(withHours, '01a1e215-2fd4-7391-a897-5d3bbc6d7a92', 3);
    clock.set(SUNDAY_EVENING);
    await beat();
    const closed = await ask('GET', '/integrations/ai-orders/status');
    const s = storeStatus(withHours.hours, SUNDAY_EVENING, TIME_ZONE);
    expect(s.open).toBe(false);
    expect(closed.json()).toEqual({
      now: SUNDAY_EVENING,
      timeZone: TIME_ZONE,
      status: 'CLOSED',
      acceptingOrders: false,
      opensAt: { day: 'MON', time: '11:00', inDays: 1 },
      message: storeMessage(s),
    });
    // Open with an end: the same rule.
    clock.set('2026-11-16T20:00:00Z'); // Monday noon in the shop
    await beat();
    const until = await ask('GET', '/integrations/ai-orders/status');
    expect(until.json()).toMatchObject({ status: 'OPEN', closesAt: '21:00' });
    expect(until.json<{ message: string }>().message).toBe(
      storeMessage(storeStatus(withHours.hours, clock.nowIso(), TIME_ZONE)),
    );
  });

  it('says orders have stopped after the last-order time, as storeStatus does (M7-T08)', async () => {
    // Sunday 6 pm in the shop; orders stopped at 5:30 pm though the hours run on.
    const limited = cassidysMenu(LOCATION);
    limited.hours = {};
    limited.lastOrder = { SUN: { allOrders: '17:30' } };
    await push(limited, '01a1e215-2fd4-7391-a897-5d3bbc6d7a93', 4);
    clock.set(SUNDAY_EVENING);
    await beat();
    const res = await ask('GET', '/integrations/ai-orders/status');
    const s = storeStatus(limited.hours, SUNDAY_EVENING, TIME_ZONE, {
      lastOrder: limited.lastOrder,
    });
    expect(s.open).toBe(false);
    expect(res.json()).toMatchObject({
      status: 'CLOSED',
      acceptingOrders: false,
      message: storeMessage(s),
    });
    expect(res.json<{ message: string }>().message).toMatch(/^We've stopped taking orders/);
  });

  it('quotes as the engine prices, and explains a cart it cannot price', async () => {
    const cart = {
      lines: [
        { itemId: 'pizza_cheese', variantId: 'large', modifiers: [{ modifierId: 'pepperoni' }] },
      ],
    };
    const ok = await ask('POST', '/integrations/ai-orders/quote', {
      fulfillment: { type: 'PICKUP' },
      cart,
    });
    expect(ok.statusCode).toBe(200);
    // The cart as the hub reads it (the contract's defaults filled in), then priced.
    const parsed = AiOrderQuoteRequestSchema.parse({ fulfillment: { type: 'PICKUP' }, cart });
    const priced = price({ ...parsed.cart, couponCodes: [] }, document, ctx());
    expect(priced.ok).toBe(true);
    expect(ok.json()).toEqual(JSON.parse(JSON.stringify({ ...priced, menuVersionId: VERSION_ID })));

    const bad = { lines: [{ itemId: 'bread_sticks', variantId: 'regular' }] };
    const no = await ask('POST', '/integrations/ai-orders/quote', {
      fulfillment: { type: 'PICKUP' },
      cart: bad,
    });
    expect(no.statusCode).toBe(200);
    const parsedCart = AiOrderQuoteRequestSchema.parse({
      fulfillment: { type: 'PICKUP' },
      cart: bad,
    }).cart;
    const result = price({ ...parsedCart, couponCodes: [] }, document, ctx());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(no.json()).toEqual(
      JSON.parse(
        JSON.stringify({
          ...result,
          clarifications: clarifyForAgent(result.errors, parsedCart, document, {
            at: clock.nowIso(),
            timeZone: TIME_ZONE,
          }),
        }),
      ),
    );
  });

  it('refuses as the hub does: pickup only, too large, strict body, prices from the agent', async () => {
    const one = [{ itemId: 'pizza_cheese', variantId: 'large' }];
    const delivery = await ask('POST', '/integrations/ai-orders/quote', {
      fulfillment: { type: 'DELIVERY' },
      cart: { lines: one },
    });
    expect(delivery.statusCode).toBe(422);
    expect(withoutRequestId(delivery.json())).toEqual({
      error: {
        code: 'AI_FULFILLMENT_NOT_SUPPORTED',
        message: 'AI phone orders are pickup only for now; delivery comes with address matching',
        retryable: false,
      },
    });
    const large = await ask('POST', '/integrations/ai-orders/quote', {
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [{ itemId: 'pizza_cheese', variantId: 'large', quantity: 31 }] },
    });
    expect(large.statusCode).toBe(422);
    expect(large.json<{ error: { code: string; details: unknown } }>().error).toMatchObject({
      code: 'AI_ORDER_TOO_LARGE',
      details: { items: 31 },
    });
    for (const cart of [
      { lines: [{ itemId: 'pizza_cheese', variantId: 'large', priceCents: 1 }] },
      { lines: one, couponCodes: ['LG2OFF'] },
      { lines: one, manualDiscount: { kind: 'AMOUNT', cents: 100 } },
      { lines: [] },
    ]) {
      const res = await ask('POST', '/integrations/ai-orders/quote', {
        fulfillment: { type: 'PICKUP' },
        cart,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: { code: 'VALIDATION_FAILED', message: 'Invalid body', path: 'body' },
      });
    }
    const totalField = await ask('POST', '/integrations/ai-orders/quote', {
      fulfillment: { type: 'PICKUP' },
      cart: { lines: one },
      totalCents: 100,
    });
    expect(totalField.statusCode).toBe(400);
  });

  describe.skipIf(!existsSync(FIXTURES))('against the recorded hub answers', () => {
    it('serves the recorded menu schema and its exact tag', async () => {
      const recorded = fixture('menu_schema');
      const res = await ask('GET', '/integrations/ai/menu-schema');
      expect(res.statusCode).toBe(recorded.status);
      expect(res.json()).toEqual(recorded.body);
      expect(res.headers.etag).toBe(recorded.headers['etag']);
      const notModified = fixture('menu_schema_304');
      const again = await ask('GET', '/integrations/ai/menu-schema', undefined, {
        'if-none-match': notModified.headers['etag'],
      });
      expect(again.statusCode).toBe(304);
      expect(again.headers.etag).toBe(notModified.headers['etag']);
    });

    it('gives the recorded status', async () => {
      const recorded = fixture('status_open');
      const res = await ask('GET', '/integrations/ai-orders/status');
      expect(res.statusCode).toBe(recorded.status);
      expect(res.json()).toEqual(recorded.body);
    });

    const quoteFixtures = existsSync(FIXTURES)
      ? readdirSync(FIXTURES)
          .filter((f) => /^(quote_ok_|clarify_|error_)/.test(f))
          .map((f) => f.replace(/\.json$/, ''))
      : [];
    it.each(quoteFixtures)('answers %s as the hub did', async (name) => {
      const recorded = fixture(name);
      expect(recorded.request.path).toBe('/integrations/ai-orders/quote');
      const res = await ask('POST', recorded.request.path, recorded.request.body);
      expect(res.statusCode).toBe(recorded.status);
      expect(withoutRequestId(res.json())).toEqual(withoutRequestId(recorded.body));
    });

    it.each([
      'create_not_priceable_422',
      'create_note_too_long',
      'create_bad_phone',
      'create_id_mismatch',
      'create_no_idempotency_key',
    ])('refuses %s as the hub did, storing nothing', async (name) => {
      const recorded = fixture(name);
      const key = recorded.request.idempotency_key;
      const res = await ask(
        'POST',
        recorded.request.path,
        recorded.request.body,
        key === undefined ? {} : { 'idempotency-key': key },
      );
      expect(res.statusCode).toBe(recorded.status);
      expect(withoutRequestId(res.json())).toEqual(withoutRequestId(recorded.body));
      const pulled = await app.inject({ method: 'GET', url: '/v1/hub/ai-orders', headers: hub });
      expect(pulled.json()).toEqual({ orders: [] });
    });

    it('agrees with the recorded auth refusals', async () => {
      for (const [name, headers] of [
        ['auth_missing', {}],
        ['auth_invalid', { 'x-api-key': `${AGENT_KEY}-not` }],
      ] as const) {
        const recorded = fixture(name);
        const res = await app.inject({
          method: 'GET',
          url: '/v1/integrations/ai-orders/status',
          headers,
        });
        expect(res.statusCode).toBe(recorded.status);
        expect(withoutRequestId(res.json())).toEqual(withoutRequestId(recorded.body));
      }
    });
  });
});
