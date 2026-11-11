import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MenuDocumentSchema, type MenuDocument, type QuoteResult } from '@cassidys/contracts';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { buildOrderingApp, memoryOrderingStore, type OrderingStore } from '../src/index';

/**
 * M8-T01/T03 (ADR-0015): the hosted ordering service. The hub pushes the published menu and
 * a heartbeat; customers read the menu and get totals from the same pricing engine the hub
 * runs. Nothing here ever calls the hub.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';
const VERSION = '019a4b2c-0000-7000-8000-00000000aa01';
const hub = { authorization: `Bearer ${HUB_KEY}` };

describe('the ordering service: menu, store state and quotes (M8-T01, M8-T03)', () => {
  let app: FastifyInstance, store: OrderingStore;
  // A Tuesday afternoon in the shop's zone.
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document: MenuDocument = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const menuPush = {
    versionId: VERSION,
    version: 3,
    publishedAt: '2026-11-10T18:00:00.000Z',
    storeName: "Cassidy's Pizza",
    phone: '555-0100',
    timeZone: 'America/Los_Angeles',
    document,
  };
  const pushMenu = (payload: object = menuPush, headers: Record<string, string> = hub) =>
    app.inject({ method: 'PUT', url: '/v1/hub/menu', headers, payload });
  const beat = (payload: object = { accepting: true }, headers: Record<string, string> = hub) =>
    app.inject({ method: 'POST', url: '/v1/hub/heartbeat', headers, payload });
  const storeState = async () =>
    (await app.inject({ method: 'GET', url: '/v1/store' })).json<{
      name: string | null;
      phone: string | null;
      accepting: boolean;
      reason: string;
      delivery: boolean;
    }>();
  const item = document.items.find((i) => i.variants.length > 0 && i.modifierGroupIds.length === 0);
  const cart = () => ({
    lines: [
      {
        lineId: 'l-1',
        itemId: item?.id ?? '',
        variantId: item?.variants[0]?.id ?? '',
        quantity: 2,
        modifiers: [],
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  });
  const quote = (payload: object = { cart: cart(), fulfillmentType: 'PICKUP' }) =>
    app.inject({ method: 'POST', url: '/v1/quote', payload });

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    store = memoryOrderingStore();
    app = buildOrderingApp({ store, clock, hubKey: HUB_KEY });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('before the hub has ever spoken, takes no orders and says why', async () => {
    expect(await storeState()).toEqual({
      name: null,
      phone: null,
      accepting: false,
      reason: 'NO_MENU',
      delivery: false,
      texts: false,
      menuVersionId: null,
    });
    expect((await app.inject({ method: 'GET', url: '/v1/menu' })).statusCode).toBe(503);
    expect((await quote()).statusCode).toBe(503);
  });

  it('only the hub, with its key, can publish a menu or send a heartbeat', async () => {
    for (const headers of [
      {},
      { authorization: 'Bearer wrong-key-0123456789abcdef0123' },
      { authorization: HUB_KEY },
    ] as Record<string, string>[]) {
      expect((await pushMenu(menuPush, headers)).statusCode).toBe(401);
      expect((await beat({ accepting: true }, headers)).statusCode).toBe(401);
    }
    expect(await store.menu()).toBeUndefined();
    expect((await pushMenu({ ...menuPush, document: { items: [] } })).statusCode).toBe(400);
    expect((await pushMenu()).statusCode).toBe(200);
    expect((await store.menu())?.versionId).toBe(VERSION);
  });

  it('with a menu and a fresh heartbeat it is open for orders and serves that menu', async () => {
    await pushMenu();
    // A menu alone is not enough: nobody has heard from the shop.
    expect(await storeState()).toMatchObject({ accepting: false, reason: 'HUB_SILENT' });
    expect((await beat()).statusCode).toBe(200);
    expect(await storeState()).toEqual({
      name: "Cassidy's Pizza",
      phone: '555-0100',
      accepting: true,
      reason: 'OK',
      delivery: false,
      texts: false,
      // M8-T08: an open page reloads the menu when this changes.
      menuVersionId: VERSION,
    });
    // The hub says when it can also take online deliveries.
    await beat({ accepting: true, delivery: true });
    expect((await storeState()).delivery).toBe(true);
    const menu = await app.inject({ method: 'GET', url: '/v1/menu' });
    expect(menu.statusCode).toBe(200);
    const body = menu.json<{ versionId: string; document: Record<string, unknown> }>();
    expect(body.versionId).toBe(VERSION);
    expect((body.document['items'] as unknown[]).length).toBe(document.items.length);
    // Customers get what they need to order, never the shop's coupon codes or policies.
    expect(document.coupons.length).toBeGreaterThan(0);
    expect(Object.keys(body.document)).not.toContain('coupons');
    expect(Object.keys(body.document)).not.toContain('policies');
    expect(JSON.stringify(body.document)).not.toContain(document.coupons[0]?.code ?? '~');
  });

  it('a customer cannot give themselves a staff discount, or send an oversized cart', async () => {
    await pushMenu();
    await beat();
    const discounted = await quote({
      cart: { ...cart(), manualDiscount: { kind: 'PERCENT', bps: 10_000, reason: 'x' } },
      fulfillmentType: 'PICKUP',
    });
    expect(discounted.statusCode).toBe(400);
    const line = cart().lines[0];
    const huge = await quote({
      cart: { ...cart(), lines: Array.from({ length: 41 }, () => line) },
      fulfillmentType: 'PICKUP',
    });
    expect(huge.statusCode).toBe(400);
    expect(
      (
        await quote({
          cart: { ...cart(), lines: [{ ...line, quantity: 21 }] },
          fulfillmentType: 'PICKUP',
        })
      ).statusCode,
    ).toBe(400);
  });

  it('answers plainly to what is not a request it knows, echoing nothing', async () => {
    const lost = await app.inject({ method: 'GET', url: '/v1/<script>alert(1)</script>' });
    expect(lost.statusCode).toBe(404);
    expect(lost.body).not.toContain('script');
    expect(lost.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');
    const text = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      headers: { 'content-type': 'application/xml' },
      payload: '<order/>',
    });
    expect(text.statusCode).toBe(415);
    expect(text.json<{ error: { code: string } }>().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    const big = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024 + 10) }),
    });
    expect(big.statusCode).toBe(413);
    expect(big.json<{ error: { code: string } }>().error.code).toBe('BODY_TOO_LARGE');
  });

  it('serves the storefront`s own files to a browser, and only those', async () => {
    const site = new Map([
      [
        '/index.html',
        {
          body: Buffer.from('<!doctype html><title>Order</title>'),
          type: 'text/html; charset=utf-8',
        },
      ],
      [
        '/assets/app-abc123.js',
        { body: Buffer.from('console.log(1)'), type: 'text/javascript; charset=utf-8' },
      ],
    ]);
    const shop = buildOrderingApp({ store, clock, hubKey: HUB_KEY, site });
    await shop.ready();
    const get = (url: string, method: 'GET' | 'POST' = 'GET') => shop.inject({ method, url });
    const home = await get('/');
    expect(home.statusCode).toBe(200);
    expect(home.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(home.body).toContain('<title>Order</title>');
    // The page loads only its own files, cannot be framed, and is not cached past a deploy.
    expect(home.headers['content-security-policy']).toMatch(
      /default-src 'self'.*frame-ancestors 'none'/,
    );
    expect(home.headers['cache-control']).toBe('no-cache');
    expect(home.headers['x-content-type-options']).toBe('nosniff');
    // An address that is not a file is the page (a reload on any screen works).
    expect((await get('/order/status?x=1')).body).toContain('<title>Order</title>');
    const script = await get('/assets/app-abc123.js');
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(script.headers['cache-control']).toMatch(/immutable/);
    expect(script.headers['content-security-policy']).toBeUndefined();
    // A file that is not there is not there; the API is never the page; nothing is written.
    for (const url of [
      '/assets/missing.js',
      '/assets/missing',
      '/../../etc/passwd.txt',
      '/v1/nothing',
      '/v1',
    ])
      expect((await get(url)).statusCode, url).toBe(404);
    expect((await get('/', 'POST')).statusCode).toBe(404);
    const api = await get('/v1/store');
    expect(api.headers['x-content-type-options']).toBe('nosniff');
    // What the service says is never kept by a cache in between; the page's files may be.
    expect(api.headers['cache-control']).toBe('no-store');
    expect((await get('/v1/nothing')).headers['cache-control']).toBe('no-store');
    expect(api.json<{ reason: string }>().reason).toBe('NO_MENU');
    await shop.close();
    // Without a storefront the address answers plainly, as before.
    expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
  });

  it('quotes are limited per address too', async () => {
    await pushMenu();
    await beat();
    const from = (ip: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/quote',
        remoteAddress: ip,
        payload: { cart: cart(), fulfillmentType: 'PICKUP' },
      });
    for (let i = 0; i < 60; i++)
      expect((await from('2001:db8:1:2::' + String(i))).statusCode).toBe(200);
    // The sixty-first from the same IPv6 network waits, whatever the last half of the address.
    expect((await from('2001:db8:1:2:ffff::1')).statusCode).toBe(429);
    expect((await from('2001:db8:1:3::1')).statusCode).toBe(200);
  });

  it('pauses by itself when the hub goes silent for a minute, and resumes on the next heartbeat', async () => {
    await pushMenu();
    await beat();
    clock.advance(59_000);
    expect((await storeState()).accepting).toBe(true);
    clock.advance(2_000);
    expect(await storeState()).toMatchObject({ accepting: false, reason: 'HUB_SILENT' });
    expect((await quote()).statusCode).toBe(503);
    await beat();
    expect((await storeState()).accepting).toBe(true);
  });

  it('the shop can pause online ordering; the storefront says so', async () => {
    await pushMenu();
    await beat({ accepting: false });
    expect(await storeState()).toMatchObject({ accepting: false, reason: 'PAUSED' });
    const refused = await quote();
    expect(refused.statusCode).toBe(503);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('ORDERING_PAUSED');
  });

  it('prices a cart with the shop`s engine, as a web order, at the time it is asked', async () => {
    await pushMenu();
    await beat();
    const res = await quote();
    expect(res.statusCode).toBe(200);
    const result = res.json<QuoteResult & { menuVersionId?: string }>();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.menuVersionId).toBe(VERSION);
    const unit = item?.variants[0]?.priceCents ?? 0;
    expect(result.subtotalCents).toBe(unit * 2);
    expect(result.totalCents).toBe(result.subtotalCents + result.taxCents + result.feeCents);
    // The customer cannot choose the channel, the clock or the shop.
    const forged = await quote({
      cart: cart(),
      fulfillmentType: 'PICKUP',
      context: { channel: 'COUNTER', at: '2020-01-01T00:00:00Z' },
    });
    expect(forged.statusCode).toBe(400);
  });

  it('a cart the engine refuses comes back with its reasons, not a server error', async () => {
    await pushMenu();
    await beat();
    const res = await quote({
      cart: { ...cart(), lines: [{ ...cart().lines[0], itemId: 'no_such_item' }] },
      fulfillmentType: 'PICKUP',
    });
    expect(res.statusCode).toBe(200);
    const result = res.json<QuoteResult>();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
  });

  it('an older menu never replaces a newer one', async () => {
    await pushMenu();
    const older = await pushMenu({
      ...menuPush,
      versionId: '019a4b2c-0000-7000-8000-00000000aa00',
      version: 2,
    });
    expect(older.statusCode).toBe(409);
    expect((await store.menu())?.version).toBe(3);
    // The same version again is fine (the hub retries after a lost reply).
    expect((await pushMenu()).statusCode).toBe(200);
  });
});
