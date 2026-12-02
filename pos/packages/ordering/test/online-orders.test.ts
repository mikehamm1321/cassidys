import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  OnlineOrderForHubSchema,
  OnlineOrderPlacedSchema,
  OnlineOrderStatusViewSchema,
  type MenuDocument,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import { buildOrderingApp, memoryOrderingStore, type OrderingStore } from '../src/index';

/**
 * M8-T04a (ADR-0015): a guest places an order on the ordering service (pay at pickup or to
 * the driver); the hub claims it, creates it once and answers; the customer reads the
 * status with the secret they were given. An order the shop did not take in time is dead.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';
const hub = { authorization: `Bearer ${HUB_KEY}` };
const HUB_ORDER = '019a4b2c-0000-7000-8000-0000000000b1';

describe('guest orders on the ordering service (M8-T04a)', () => {
  let app: FastifyInstance, store: OrderingStore;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document: MenuDocument = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const unit = item?.variants[0]?.priceCents ?? 0;
  const cart = (quantity = 2) => ({
    lines: [
      {
        lineId: 'l-1',
        itemId: item?.id ?? '',
        variantId: item?.variants[0]?.id ?? '',
        quantity,
        modifiers: [],
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  });
  let total = 0;
  const pickup = (over: Record<string, unknown> = {}) => ({
    cart: cart(),
    fulfillment: { type: 'PICKUP' },
    customer: { name: 'Pat Example', phone: '+15035550100' },
    payment: 'AT_PICKUP',
    expectedTotalCents: total,
    ...over,
  });
  /**
   * Another customer's number (w87: one order may wait per phone number). For tests that
   * place several different orders and are about another rule.
   */
  const as = (n: number) => ({
    customer: { name: 'Pat Example', phone: `+1503555${String(1000 + n)}` },
  });
  const place = (
    payload: object = pickup(),
    key: string = systemIdGen.next(),
    ip = '203.0.113.7',
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': key },
      remoteAddress: ip,
      payload,
    });
  const placed = async (payload?: object, key?: string, ip?: string) => {
    const res = await place(payload, key, ip);
    expect(res.statusCode).toBe(201);
    return OnlineOrderPlacedSchema.parse(res.json());
  };
  const status = (orderId: string, token: string) =>
    app.inject({
      method: 'GET',
      url: `/v1/orders/${orderId}`,
      headers: { 'x-order-token': token },
    });
  const view = async (orderId: string, token: string) =>
    OnlineOrderStatusViewSchema.parse((await status(orderId, token)).json());
  const pending = async () =>
    (await app.inject({ method: 'GET', url: '/v1/hub/orders', headers: hub }))
      .json<{ orders: unknown[] }>()
      .orders.map((o) => OnlineOrderForHubSchema.parse(o));
  const claim = (id: string, headers: Record<string, string> = hub) =>
    app.inject({ method: 'POST', url: `/v1/hub/orders/${id}/claim`, headers });
  const result = (id: string, payload: object, headers: Record<string, string> = hub) =>
    app.inject({ method: 'POST', url: `/v1/hub/orders/${id}/result`, headers, payload });
  const accepted = { outcome: 'ACCEPTED', hubOrderId: HUB_ORDER, displayNumber: 41 };
  const code = (res: Awaited<ReturnType<typeof place>>) =>
    res.json<{ error: { code: string } }>().error.code;

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    store = memoryOrderingStore();
    app = buildOrderingApp({ store, clock, ids: systemIdGen, hubKey: HUB_KEY });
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
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart: cart(), fulfillmentType: 'PICKUP' },
    });
    total = quote.json<{ totalCents: number }>().totalCents;
    expect(total).toBeGreaterThanOrEqual(unit * 2);
  });
  afterEach(async () => {
    await app.close();
  });

  it('a guest places a pickup order; the same press again is the same order', async () => {
    const key = systemIdGen.next();
    const first = await placed(pickup(), key);
    expect(first.status).toBe('RECEIVED');
    expect(await placed(pickup(), key)).toEqual(first);
    expect(await pending()).toHaveLength(1);
    // The same key for a different order is refused, not merged.
    const other = await place(pickup({ customer: { name: 'Sam', phone: '+15035550101' } }), key);
    expect(other.statusCode).toBe(422);
    expect(code(other)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await view(first.orderId, first.statusToken)).toEqual({
      orderId: first.orderId,
      status: 'RECEIVED',
      fulfillmentType: 'PICKUP',
      totalCents: total,
      displayNumber: null,
      refusedReason: null,
    });
  });

  it('refuses what is not a whole, honest order, and stores nothing', async () => {
    const bad: [object, number, string][] = [
      [pickup({ customer: { name: 'Pat', phone: '555-0100' } }), 400, 'VALIDATION_FAILED'],
      [pickup({ payment: 'TO_DRIVER' }), 400, 'VALIDATION_FAILED'],
      [pickup({ fulfillment: { type: 'DELIVERY' } }), 400, 'VALIDATION_FAILED'],
      [pickup({ totalCents: 1 }), 400, 'VALIDATION_FAILED'],
      [pickup({ expectedTotalCents: total - 1 }), 409, 'PRICE_CHANGED'],
      [
        pickup({ cart: { ...cart(), lines: [{ ...cart().lines[0], itemId: 'no_such_item' }] } }),
        422,
        'CART_NOT_PRICEABLE',
      ],
      [pickup({ cart: { ...cart(), lines: [] } }), 422, 'CART_EMPTY'],
    ];
    for (const [payload, statusCode, errorCode] of bad) {
      const res = await place(payload);
      expect([res.statusCode, code(res)], JSON.stringify(payload).slice(0, 80)).toEqual([
        statusCode,
        errorCode,
      ]);
    }
    const noKey = await app.inject({ method: 'POST', url: '/v1/orders', payload: pickup() });
    expect(noKey.statusCode).toBe(400);
    expect(await pending()).toEqual([]);
    // A price that changed comes back with the new total, so the customer can agree to it.
    const changed = await place(pickup({ expectedTotalCents: total - 1 }));
    expect(changed.json<{ error: { details: { totalCents: number } } }>().error.details).toEqual({
      totalCents: total,
    });
  });

  it('takes no order while the shop is paused or silent', async () => {
    const key = systemIdGen.next();
    const before = await placed(pickup(), key);
    clock.advance(61_000);
    // A repeat of a press already stored is still answered: the customer keeps their order.
    expect(await placed(pickup(), key)).toEqual(before);
    const silent = await place();
    expect(silent.statusCode).toBe(503);
    expect(code(silent)).toBe('ORDERING_PAUSED');
    expect(await pending()).toHaveLength(1);
  });

  it('a delivery carries its address and is paid to the driver', async () => {
    const zone = document.delivery.zones[0];
    if (!zone) throw new Error('The placeholder menu needs a delivery zone for this test');
    const delivery = {
      cart: cart(4),
      fulfillment: { type: 'DELIVERY', deliveryZoneId: zone.id },
      customer: { name: 'Pat Example', phone: '+15035550100' },
      address: { line1: '1 Main St', city: 'Portland', region: 'OR', postalCode: '97201' },
      payment: 'TO_DRIVER',
      expectedTotalCents: 0,
    };
    // Until the hub says it takes online deliveries, none is accepted.
    const early = await place(delivery);
    expect([early.statusCode, code(early)]).toEqual([409, 'DELIVERY_UNAVAILABLE']);
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true, delivery: true },
    });
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart: cart(4), fulfillmentType: 'DELIVERY', deliveryZoneId: zone.id },
    });
    const quoted = quote.json<{ ok: boolean; totalCents: number }>();
    expect(quoted.ok).toBe(true);
    const order = await placed({ ...delivery, expectedTotalCents: quoted.totalCents });
    const [forHub] = await pending();
    expect(forHub).toMatchObject({
      id: order.orderId,
      status: 'RECEIVED',
      quotedTotalCents: quoted.totalCents,
      request: { address: { line1: '1 Main St', line2: '', instructions: '' } },
    });
  });

  it('an order for later: not too soon, not too far, and only when the shop is open then (M8-T06b)', async () => {
    const at = (ms: number) => new Date(clock.now().getTime() + ms).toISOString();
    const later = (scheduledAt: string) => pickup({ fulfillment: { type: 'PICKUP', scheduledAt } });
    const MIN = 60_000;
    const soon = await place(later(at(19 * MIN)));
    expect([soon.statusCode, code(soon)]).toEqual([422, 'SCHEDULE_TOO_SOON']);
    const past = await place(later(at(-5 * MIN)));
    expect([past.statusCode, code(past)]).toEqual([422, 'SCHEDULE_TOO_SOON']);
    const far = await place(later(at(48 * 60 * MIN + MIN)));
    expect([far.statusCode, code(far)]).toEqual([422, 'SCHEDULE_TOO_FAR']);
    expect(await pending()).toEqual([]);

    // The shop's hours: Tuesday 11:00 to 21:00 only (it is Tuesday 14:00 there now).
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: '019a4b2c-0000-7000-8000-00000000aa02',
        version: 2,
        publishedAt: '2026-11-10T21:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document: { ...document, hours: { TUE: [{ open: '11:00', close: '21:00' }] } },
      },
    });
    // 21:30 on Tuesday, and 12:00 on Wednesday: closed both times.
    for (const closed of ['2026-11-11T05:30:00.000Z', '2026-11-11T20:00:00.000Z']) {
      const res = await place(later(closed));
      expect([res.statusCode, code(res)], closed).toEqual([422, 'SCHEDULE_CLOSED']);
    }
    // 18:30 on Tuesday: taken, handed to the hub with its time, shown to the customer.
    const wanted = '2026-11-11T02:30:00.000Z';
    const order = await placed(later(wanted));
    expect((await pending())[0]?.request.fulfillment).toEqual({
      type: 'PICKUP',
      scheduledAt: wanted,
    });
    expect((await view(order.orderId, order.statusToken)).scheduledAt).toBe(wanted);
    // As soon as possible says so by saying nothing.
    const now = await placed(pickup(as(1)), undefined, '203.0.113.8');
    expect((await view(now.orderId, now.statusToken)).scheduledAt).toBeUndefined();
  });

  it('last-order times: refused after the time with a plain message; a later day is fine (w68)', async () => {
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: {
        versionId: '019a4b2c-0000-7000-8000-00000000aa03',
        version: 3,
        publishedAt: '2026-11-10T21:00:00.000Z',
        storeName: "Cassidy's Pizza",
        phone: '555-0100',
        timeZone: 'America/Los_Angeles',
        document: {
          ...document,
          hours: {}, // the limit under test is the last-order time, not opening hours
          lastOrder: {
            TUE: { allOrders: '21:50', delivery: '21:00' },
            WED: { allOrders: '21:50', delivery: '21:00' },
          },
        },
      },
    });
    const beat = () =>
      app.inject({
        method: 'POST',
        url: '/v1/hub/heartbeat',
        headers: hub,
        payload: { accepting: true },
      });
    // Tuesday 21:49 on the shop's clock: still taken.
    clock.set('2026-11-11T05:49:00Z');
    await beat();
    await placed(pickup(), undefined, '203.0.113.20');
    // 21:50: refused, in plain words, and nothing is stored beyond the one order.
    clock.set('2026-11-11T05:50:00Z');
    await beat();
    const late = await place(pickup(), undefined, '203.0.113.21');
    expect([late.statusCode, code(late)]).toEqual([422, 'AFTER_LAST_ORDER']);
    expect(late.json<{ error: { message: string } }>().error.message).toContain(
      'We stop taking orders at 9:50 pm',
    );
    expect(await pending()).toHaveLength(1);
    // Tomorrow 12:00 is fine tonight; tomorrow 22:00 is past Wednesday's limit.
    await placed(
      pickup({
        ...as(1),
        fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-11T20:00:00.000Z' },
      }),
      undefined,
      '203.0.113.22',
    );
    const tooLate = await place(
      pickup({ fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-12T06:00:00.000Z' } }),
      undefined,
      '203.0.113.23',
    );
    expect([tooLate.statusCode, code(tooLate)]).toEqual([422, 'SCHEDULE_AFTER_LAST_ORDER']);
    expect(await pending()).toHaveLength(2);
    // 23:00 Tuesday: the quote still works (a customer builds tomorrow's order tonight), the
    // order for now is refused, and the same order for tomorrow 12:00 is taken.
    clock.set('2026-11-11T07:00:00Z');
    await beat();
    const quoted = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart: cart(), fulfillmentType: 'PICKUP' },
    });
    expect(quoted.json<{ ok: boolean }>().ok).toBe(true);
    const now = await place(pickup(), undefined, '203.0.113.24');
    expect([now.statusCode, code(now)]).toEqual([422, 'AFTER_LAST_ORDER']);
    await placed(
      pickup({
        ...as(2),
        fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-11T20:00:00.000Z' },
      }),
      undefined,
      '203.0.113.25',
    );
  });

  it('the status needs the order`s own secret; nobody else`s works', async () => {
    const mine = await placed();
    const theirs = await placed(pickup({ customer: { name: 'Sam', phone: '+15035550101' } }));
    for (const token of ['', 'x'.repeat(32), theirs.statusToken])
      expect((await status(mine.orderId, token)).statusCode).toBe(404);
    expect((await status(systemIdGen.next(), mine.statusToken)).statusCode).toBe(404);
    expect((await status(mine.orderId, mine.statusToken)).statusCode).toBe(200);
  });

  it('only the hub lists, claims and answers orders', async () => {
    const order = await placed();
    for (const headers of [
      {},
      { authorization: 'Bearer not-the-hub-key-0123456789abcdef' },
    ] as Record<string, string>[]) {
      expect((await app.inject({ method: 'GET', url: '/v1/hub/orders', headers })).statusCode).toBe(
        401,
      );
      expect((await claim(order.orderId, headers)).statusCode).toBe(401);
      expect((await result(order.orderId, accepted, headers)).statusCode).toBe(401);
    }
    expect((await view(order.orderId, order.statusToken)).status).toBe('RECEIVED');
  });

  it('the hub claims, creates and accepts: the customer sees the number and the shop`s total', async () => {
    const order = await placed();
    // An answer before a claim is refused: the hub must say it is taking the order first.
    const tooSoon = await result(order.orderId, { ...accepted, totalCents: total });
    expect([tooSoon.statusCode, code(tooSoon)]).toEqual([409, 'ORDER_NOT_CLAIMED']);
    expect((await claim(order.orderId)).statusCode).toBe(200);
    // Claiming again (a hub that restarted) is fine, and the order is still listed for it.
    expect((await claim(order.orderId)).statusCode).toBe(200);
    expect((await pending()).map((o) => [o.id, o.status])).toEqual([[order.orderId, 'CLAIMED']]);
    expect((await view(order.orderId, order.statusToken)).status).toBe('CLAIMED');
    const done = await result(order.orderId, { ...accepted, totalCents: total + 25 });
    expect(done.statusCode).toBe(200);
    expect(await view(order.orderId, order.statusToken)).toMatchObject({
      status: 'ACCEPTED',
      displayNumber: 41,
      totalCents: total + 25,
    });
    expect(await pending()).toEqual([]);
    // The same answer again is fine (a lost reply); a different one is refused.
    expect((await result(order.orderId, { ...accepted, totalCents: total + 25 })).statusCode).toBe(
      200,
    );
    const flip = await result(order.orderId, { outcome: 'REFUSED', reason: 'Changed our mind' });
    expect(flip.statusCode).toBe(409);
    // An answered order cannot be claimed back into the hub's list.
    const again = await claim(order.orderId);
    expect([again.statusCode, code(again)]).toEqual([409, 'ORDER_SETTLED']);
    expect((await view(order.orderId, order.statusToken)).status).toBe('ACCEPTED');
    expect(await pending()).toEqual([]);
  });

  it('the hub refuses with a reason the customer can read', async () => {
    const order = await placed();
    await claim(order.orderId);
    await result(order.orderId, { outcome: 'REFUSED', reason: 'We are out of dough tonight' });
    expect(await view(order.orderId, order.statusToken)).toMatchObject({
      status: 'REFUSED',
      refusedReason: 'We are out of dough tonight',
      displayNumber: null,
    });
  });

  it('an order the shop did not take in five minutes is dead: never handed over later', async () => {
    const stale = await placed();
    clock.advance(4 * 60_000);
    // The hub is alive (heartbeat) but has not taken it.
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    expect(await pending()).toHaveLength(1);
    clock.advance(61_000);
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    expect(await pending()).toEqual([]);
    expect((await view(stale.orderId, stale.statusToken)).status).toBe('EXPIRED');
    const late = await claim(stale.orderId);
    expect(late.statusCode).toBe(409);
    expect(code(late)).toBe('ORDER_EXPIRED');
    // A claimed order does not expire: the hub has it and will answer.
    const taken = await placed();
    await claim(taken.orderId);
    clock.advance(10 * 60_000);
    expect((await view(taken.orderId, taken.statusToken)).status).toBe('CLAIMED');
    expect((await result(taken.orderId, { ...accepted, totalCents: total })).statusCode).toBe(200);
  });

  it('a customer cannot discount their own order', async () => {
    const res = await place(
      pickup({
        cart: { ...cart(), manualDiscount: { kind: 'PERCENT', bps: 10_000, reason: 'x' } },
        expectedTotalCents: 0,
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(await pending()).toEqual([]);
  });

  it('expires at five minutes exactly, and the status page reads an id in any case', async () => {
    const order = await placed();
    clock.advance(5 * 60_000 - 1);
    expect((await view(order.orderId, order.statusToken)).status).toBe('RECEIVED');
    clock.advance(1);
    expect((await view(order.orderId.toUpperCase(), order.statusToken)).status).toBe('EXPIRED');
    expect((await claim(order.orderId)).statusCode).toBe(409);
  });

  it('orders the hub holds never hide new ones from it', async () => {
    const tall = buildOrderingApp({
      store,
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      ordersPerMinute: 1000,
      maxWaiting: 1000,
    });
    await tall.ready();
    const put = (payload: object) =>
      tall.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'idempotency-key': systemIdGen.next() },
        payload,
      });
    const held: string[] = [];
    for (let i = 0; i < 55; i++)
      held.push(OnlineOrderPlacedSchema.parse((await put(pickup(as(i)))).json()).orderId);
    for (const id of held)
      await tall.inject({ method: 'POST', url: `/v1/hub/orders/${id}/claim`, headers: hub });
    clock.advance(1_000);
    const fresh = OnlineOrderPlacedSchema.parse((await put(pickup(as(99)))).json()).orderId;
    const listed = (await pending()).map((o) => o.id);
    expect(listed).toContain(fresh);
    expect(listed[0]).toBe(fresh);
    await tall.close();
  });

  it('asks customers to call when too many orders already wait for the shop', async () => {
    const small = buildOrderingApp({
      store,
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      ordersPerMinute: 1000,
      maxWaiting: 3,
    });
    await small.ready();
    let n = 0;
    const put = () =>
      small.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'idempotency-key': systemIdGen.next() },
        payload: pickup(as((n += 1))),
      });
    for (let i = 0; i < 3; i++) expect((await put()).statusCode).toBe(201);
    const fourth = await put();
    expect([fourth.statusCode, code(fourth)]).toEqual([503, 'SHOP_BUSY']);
    // N-11 (S-2): taken by the hub is still waiting for the shop's answer: no room yet.
    const [first] = await pending();
    await claim(first?.id ?? '');
    const fifth = await put();
    expect([fifth.statusCode, code(fifth)]).toEqual([503, 'SHOP_BUSY']);
    // Once the shop has answered one, there is room again.
    await result(first?.id ?? '', { ...accepted, totalCents: total });
    expect((await put()).statusCode).toBe(201);
    await small.close();
  });

  it('forgets a customer a day after their order is closed', async () => {
    const order = await placed();
    await claim(order.orderId);
    await result(order.orderId, { ...accepted, totalCents: total });
    const tick = () =>
      app.inject({
        method: 'POST',
        url: '/v1/hub/heartbeat',
        headers: hub,
        payload: { accepting: true },
      });
    clock.advance(24 * 60 * 60_000 - 1_000);
    await tick();
    expect((await status(order.orderId, order.statusToken)).statusCode).toBe(200);
    clock.advance(1_000);
    await tick();
    expect((await status(order.orderId, order.statusToken)).statusCode).toBe(404);
    // An order still open is never forgotten while the hub may still answer it: until its
    // stale time (w87: 12 hours after the claim; what happens then is tested below).
    const held = await placed();
    await claim(held.orderId);
    clock.advance(12 * 60 * 60_000 - 1);
    await tick();
    expect((await view(held.orderId, held.statusToken)).status).toBe('CLAIMED');
  });

  it('a repeat of a stored press does not use up the address`s orders', async () => {
    const key = systemIdGen.next();
    await placed(pickup(), key, '198.51.100.20');
    for (let i = 0; i < 10; i++) await placed(pickup(), key, '198.51.100.20');
    for (let i = 0; i < 5; i++) await placed(pickup(as(i)), systemIdGen.next(), '198.51.100.20');
    expect((await place(pickup(as(9)), systemIdGen.next(), '198.51.100.20')).statusCode).toBe(429);
  });

  it('one address cannot flood the shop: the seventh order in a minute waits', async () => {
    for (let i = 0; i < 6; i++) await placed(pickup(as(i)), systemIdGen.next(), '198.51.100.9');
    const seventh = await place(pickup(as(6)), systemIdGen.next(), '198.51.100.9');
    expect(seventh.statusCode).toBe(429);
    // Nothing of the refused one is kept or handed to the shop.
    expect(await pending()).toHaveLength(6);
    // Someone else is not affected, and a minute later neither is the first.
    await placed(pickup(as(7)), systemIdGen.next(), '198.51.100.10');
    clock.advance(61_000);
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    await placed(pickup(as(8)), systemIdGen.next(), '198.51.100.9');
  });

  describe('order texts (M8-T07b)', () => {
    const beat = (payload: object) =>
      app.inject({ method: 'POST', url: '/v1/hub/heartbeat', headers: hub, payload });
    const texts = async () =>
      (await app.inject({ method: 'GET', url: '/v1/store' })).json<{ texts: boolean }>().texts;

    it('the website offers texts only while the hub says it can send them', async () => {
      // A hub that never mentions texts (an older one) cannot send them.
      expect(await texts()).toBe(false);
      expect((await beat({ accepting: true, texts: true })).statusCode).toBe(200);
      expect(await texts()).toBe(true);
      // Not while the shop takes no orders, and not once the hub has gone silent.
      await beat({ accepting: false, texts: true });
      expect(await texts()).toBe(false);
      await beat({ accepting: true, texts: true });
      clock.advance(61_000);
      expect(await texts()).toBe(false);
      await beat({ accepting: true, texts: false });
      expect(await texts()).toBe(false);
      expect((await beat({ accepting: true, texts: 'yes' })).statusCode).toBe(400);
    });

    it('the customer`s yes travels to the hub with the order; no answer travels as nothing', async () => {
      await beat({ accepting: true, texts: true });
      await placed(pickup({ ...as(1), textOptIn: true }));
      await placed(pickup(as(2)));
      await placed(pickup({ ...as(3), textOptIn: false }));
      expect((await pending()).map((o) => o.request.textOptIn)).toEqual([true, undefined, false]);
      // Only a yes or a no: anything else is not an order.
      expect((await place(pickup({ textOptIn: 'yes' }))).statusCode).toBe(400);
    });

    it('a yes the shop cannot honour is not kept: the hub never sees it', async () => {
      // An open page from before the shop switched texts off (or an older hub).
      const key = systemIdGen.next();
      const first = await placed(pickup({ textOptIn: true }), key);
      const [order] = await pending();
      expect(order?.request).not.toHaveProperty('textOptIn');
      // The same press again is still the same order, whatever the shop says by then.
      await beat({ accepting: true, texts: true });
      expect((await placed(pickup({ textOptIn: true }), key)).orderId).toBe(first.orderId);
      expect(await pending()).toHaveLength(1);
      expect((await pending())[0]?.request).not.toHaveProperty('textOptIn');
    });
  });
});
