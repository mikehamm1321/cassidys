import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MenuDocumentSchema, OnlineOrderPlacedSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';

/**
 * w87: what a stranger on the internet can send the ordering service. Each answer is a
 * plain status and error code, and never repeats what was sent (a marker in every input).
 */
const HUB_KEY = 'hub-key-for-route-tests-0123456789abcdef'; // secret-scan: allow (test-only key)
const MARK = 'ZQMARKER';
const ORDER_ID = '019a4b2c-0000-7000-8000-0000000000c1';

describe('the ordering service`s routes, as a stranger can call them (w87)', () => {
  let app: ReturnType<typeof buildOrderingApp>;
  type Answer = Awaited<ReturnType<typeof app.inject>>;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const cart = {
    lines: [
      {
        itemId: item?.id ?? '',
        variantId: item?.variants[0]?.id ?? '',
        quantity: 1,
        modifiers: [],
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  };
  const hub = { authorization: `Bearer ${HUB_KEY}` };
  let total = 0;
  const order = (over: Record<string, unknown> = {}) => ({
    cart,
    fulfillment: { type: 'PICKUP' },
    customer: { name: `Pat ${MARK}`, phone: '+15035550100' },
    payment: 'AT_PICKUP',
    expectedTotalCents: total,
    ...over,
  });
  const error = (res: Answer) => res.json<{ error: { code: string; message: string } }>().error;
  /** Status and code, and nothing sent comes back. */
  const refused = (res: Answer, status: number, code: string) => {
    expect([res.statusCode, error(res).code]).toEqual([status, code]);
    expect(res.body).not.toContain(MARK);
    expect(res.body).not.toContain(HUB_KEY);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  };
  const place = (payload: unknown, key: string = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': key },
      payload: payload as object,
    });

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    app = buildOrderingApp({
      store: memoryOrderingStore(),
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      maxWaitingPerPhone: 100,
    });
    await app.ready();
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: '019a4b2c-0000-7000-8000-00000000aa01',
        version: 1,
        publishedAt: '2026-11-10T18:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document,
      },
    });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    total = (
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart, fulfillmentType: 'PICKUP' },
      })
    ).json<{ totalCents: number }>().totalCents;
  });
  afterEach(async () => {
    await app.close();
  });

  it('refuses an oversized body before reading it, on customer and hub routes alike', async () => {
    const big = JSON.stringify({ pad: MARK.repeat(300_000) });
    for (const [method, url] of [
      ['POST', '/v1/orders'],
      ['POST', '/v1/quote'],
      ['PUT', '/v1/hub/menu'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { 'content-type': 'application/json', 'idempotency-key': systemIdGen.next() },
        payload: big,
      });
      refused(res, 413, 'BODY_TOO_LARGE');
    }
  });

  it('takes JSON only, and says so for anything else or for broken JSON', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/xml']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'content-type': type, 'idempotency-key': systemIdGen.next() },
        payload: `name=${MARK}`,
      });
      refused(res, 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    const broken = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'content-type': 'application/json', 'idempotency-key': systemIdGen.next() },
      payload: `{"customer": "${MARK}`,
    });
    refused(broken, 400, 'VALIDATION_FAILED');
  });

  it('refuses a field it does not know anywhere in an order, a quote or a heartbeat', async () => {
    for (const payload of [
      order({ price: 0, note: MARK }),
      order({ customer: { name: 'Pat', phone: '+15035550100', vip: MARK } }),
      order({ cart: { ...cart, staffNote: MARK } }),
      order({ fulfillment: { type: 'PICKUP', driver: MARK } }),
      order({ payment: MARK }),
      order({ customer: { name: 'Pat', phone: MARK } }),
    ])
      refused(await place(payload), 400, 'VALIDATION_FAILED');
    refused(
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart, fulfillmentType: 'PICKUP', channel: MARK },
      }),
      400,
      'VALIDATION_FAILED',
    );
    refused(
      await app.inject({
        method: 'POST',
        url: '/v1/hub/heartbeat',
        headers: hub,
        payload: { accepting: true, extra: MARK },
      }),
      400,
      'VALIDATION_FAILED',
    );
    // Nothing of these reached the shop.
    const listed = await app.inject({ method: 'GET', url: '/v1/hub/orders', headers: hub });
    expect(listed.json<{ orders: unknown[] }>().orders).toEqual([]);
  });

  it('a press key replayed with another body is refused, never merged; a missing or odd key too', async () => {
    const key = systemIdGen.next();
    const first = OnlineOrderPlacedSchema.parse((await place(order(), key)).json());
    refused(
      await place(order({ customer: { name: `Sam ${MARK}`, phone: '+15035550101' } }), key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    refused(
      await place(order({ expectedTotalCents: total + 1 }), key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    // The first is still the one on file, unchanged.
    expect(OnlineOrderPlacedSchema.parse((await place(order(), key)).json())).toEqual(first);
    const none = await app.inject({ method: 'POST', url: '/v1/orders', payload: order() });
    refused(none, 400, 'VALIDATION_FAILED');
    refused(await place(order(), 'short'), 400, 'VALIDATION_FAILED');
    refused(await place(order(), `${MARK}${'x'.repeat(200)}`), 400, 'VALIDATION_FAILED');
  });

  it('a status token that is tampered with, borrowed or missing finds nothing', async () => {
    const mine = OnlineOrderPlacedSchema.parse((await place(order())).json());
    const theirs = OnlineOrderPlacedSchema.parse((await place(order())).json());
    const read = (id: string, token?: string) =>
      app.inject({
        method: 'GET',
        url: `/v1/orders/${id}`,
        headers: token === undefined ? {} : { 'x-order-token': token },
      });
    expect((await read(mine.orderId, mine.statusToken)).statusCode).toBe(200);
    const flipped = mine.statusToken.slice(0, -1) + (mine.statusToken.endsWith('A') ? 'B' : 'A');
    for (const token of [
      flipped,
      theirs.statusToken,
      `${mine.statusToken}x`,
      mine.statusToken.slice(1),
      MARK,
      '',
      undefined,
    ])
      refused(await read(mine.orderId, token), 404, 'ORDER_NOT_FOUND');
    // An id that is not one at all.
    refused(await read(MARK, mine.statusToken), 400, 'VALIDATION_FAILED');
    // A real-looking id that does not exist answers exactly like a wrong token.
    refused(await read(ORDER_ID, mine.statusToken), 404, 'ORDER_NOT_FOUND');
  });

  it('every hub route needs the hub key, exactly', async () => {
    const routes = [
      ['PUT', '/v1/hub/menu', {}],
      ['POST', '/v1/hub/heartbeat', { accepting: false }],
      ['GET', '/v1/hub/orders', undefined],
      ['POST', `/v1/hub/orders/${ORDER_ID}/claim`, {}],
      ['POST', `/v1/hub/orders/${ORDER_ID}/result`, { outcome: 'REFUSED', reason: 'x' }],
    ] as const;
    const wrong = [
      {},
      { authorization: '' },
      { authorization: 'Bearer ' },
      { authorization: `Bearer ${MARK}${'k'.repeat(40)}` },
      { authorization: `Bearer ${HUB_KEY}x` },
      { authorization: `Bearer ${HUB_KEY.slice(0, -1)}` },
      { authorization: `bearer ${HUB_KEY}` },
      { authorization: `Basic ${HUB_KEY}` },
      { authorization: HUB_KEY },
      { 'x-api-key': HUB_KEY },
    ];
    for (const [method, url, payload] of routes)
      for (const headers of wrong) {
        const res = await app.inject({
          method,
          url,
          headers,
          ...(payload === undefined ? {} : { payload }),
        });
        refused(res, 401, 'UNAUTHENTICATED');
      }
    // The shop is still open: nothing a stranger sent reached it.
    const store = await app.inject({ method: 'GET', url: '/v1/store' });
    expect(store.json<{ accepting: boolean }>().accepting).toBe(true);
  });

  it('a method a route does not take is refused with what it takes', async () => {
    for (const [method, url, allow] of [
      ['DELETE', '/v1/orders', 'POST'],
      ['GET', '/v1/orders', 'POST'],
      ['GET', '/v1/quote', 'POST'],
      ['PUT', `/v1/orders/${ORDER_ID}`, 'GET, HEAD'],
      ['DELETE', `/v1/orders/${ORDER_ID}`, 'GET, HEAD'],
      ['POST', '/v1/store', 'GET, HEAD'],
      ['PATCH', '/v1/menu', 'GET, HEAD'],
      ['DELETE', '/v1/hub/menu', 'PUT'],
      ['GET', '/v1/hub/heartbeat', 'POST'],
      ['POST', '/v1/hub/orders', 'GET, HEAD'],
      ['GET', `/v1/hub/orders/${ORDER_ID}/claim`, 'POST'],
      ['PUT', `/v1/hub/orders/${ORDER_ID}/result`, 'POST'],
    ] as const) {
      const res = await app.inject({ method, url });
      refused(res, 405, 'METHOD_NOT_ALLOWED');
      expect(res.headers.allow, `${method} ${url}`).toBe(allow);
    }
    // An address the service does not have at all is simply not found.
    refused(await app.inject({ method: 'GET', url: `/v1/${MARK}` }), 404, 'NOT_FOUND');
    refused(await app.inject({ method: 'DELETE', url: `/v1/${MARK}` }), 404, 'NOT_FOUND');
  });
});
