import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  OnlineOrderPlacedSchema,
  OnlineOrderStatusViewSchema,
  type MenuDocument,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import {
  addressKey,
  buildOrderingApp,
  ipv6Prefix,
  memoryOrderingStore,
  sweepOrders,
  UNCONFIRMED_MESSAGE,
  type OrderingAppOptions,
  type OrderingStore,
} from '../src/index';

/**
 * w87: an order the hub claimed and never answered is closed and forgotten on the usual
 * schedule; one order may wait per phone number; IPv6 visitors are limited per /48 too.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef'; // secret-scan: allow (test-only key)
const hub = { authorization: `Bearer ${HUB_KEY}` };
const HUB_ORDER = '019a4b2c-0000-7000-8000-0000000000b1';
const HOUR = 60 * 60_000;

describe('orders the shop never answered, and limits per number and network (w87)', () => {
  let app: FastifyInstance, store: OrderingStore;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document: MenuDocument = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const cart = {
    lines: [
      {
        lineId: 'l-1',
        itemId: item?.id ?? '',
        variantId: item?.variants[0]?.id ?? '',
        quantity: 1,
        modifiers: [],
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  };
  let total = 0;
  const phoneOf = (n: number) => `+1503555${String(1000 + n)}`;
  const pickup = (n = 0) => ({
    cart,
    fulfillment: { type: 'PICKUP' },
    customer: { name: 'Test Customer', phone: phoneOf(n) },
    payment: 'AT_PICKUP',
    expectedTotalCents: total,
  });
  const menuPush = (phone: string | null) => ({
    versionId: '019a4b2c-0000-7000-8000-00000000aa01',
    version: 1,
    publishedAt: '2026-11-10T18:00:00.000Z',
    storeName: "Cassidy's Pizza",
    phone,
    timeZone: 'America/Los_Angeles',
    document,
  });
  const start = async (
    over: Partial<OrderingAppOptions> = {},
    phone: string | null = '555-0100',
  ) => {
    await app.close();
    app = buildOrderingApp({ store, clock, ids: systemIdGen, hubKey: HUB_KEY, ...over });
    await app.ready();
    await app.inject({
      method: 'PUT',
      url: '/v1/hub/menu',
      headers: hub,
      payload: menuPush(phone),
    });
    await beat();
  };
  const beat = () =>
    app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  const place = (payload: object, key: string = systemIdGen.next(), ip = '203.0.113.7') =>
    app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': key },
      remoteAddress: ip,
      payload,
    });
  const placed = async (payload: object = pickup(), key?: string, ip?: string) => {
    const res = await place(payload, key, ip);
    expect(res.statusCode).toBe(201);
    return OnlineOrderPlacedSchema.parse(res.json());
  };
  const status = (o: { orderId: string; statusToken: string }) =>
    app.inject({
      method: 'GET',
      url: `/v1/orders/${o.orderId}`,
      headers: { 'x-order-token': o.statusToken },
    });
  const view = async (o: { orderId: string; statusToken: string }) =>
    OnlineOrderStatusViewSchema.parse((await status(o)).json());
  const listed = async () =>
    (await app.inject({ method: 'GET', url: '/v1/hub/orders', headers: hub }))
      .json<{ orders: { id: string }[] }>()
      .orders.map((o) => o.id);
  const claim = (id: string) =>
    app.inject({ method: 'POST', url: `/v1/hub/orders/${id}/claim`, headers: hub });
  const answer = (id: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${id}/result`,
      headers: hub,
      payload: { outcome: 'ACCEPTED', hubOrderId: HUB_ORDER, displayNumber: 41, totalCents: total },
    });
  const code = (res: Awaited<ReturnType<typeof place>>) =>
    res.json<{ error: { code: string } }>().error.code;

  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    store = memoryOrderingStore();
    app = buildOrderingApp({ store, clock, ids: systemIdGen, hubKey: HUB_KEY });
    await app.ready();
    await start();
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart, fulfillmentType: 'PICKUP' },
    });
    total = quote.json<{ totalCents: number }>().totalCents;
  });
  afterEach(async () => {
    await app.close();
  });

  describe('a claimed order the hub never answers', () => {
    it('is closed 12 hours after the claim, says "not confirmed", and is forgotten a day later', async () => {
      const order = await placed();
      expect((await claim(order.orderId)).statusCode).toBe(200);
      clock.advance(12 * HOUR - 1);
      await beat();
      expect((await view(order)).status).toBe('CLAIMED');
      expect(await listed()).toEqual([order.orderId]);

      clock.advance(1);
      // The page says neither "accepted" nor "cancelled": only that nobody confirmed it.
      expect(await view(order)).toMatchObject({
        status: 'EXPIRED',
        refusedReason: UNCONFIRMED_MESSAGE,
        displayNumber: null,
      });
      // The hub is no longer asked for it.
      expect(await listed()).toEqual([]);

      // Forgotten on the usual schedule: 24 hours after it closed, with its customer data.
      clock.advance(24 * HOUR - 1);
      await beat();
      expect((await status(order)).statusCode).toBe(200);
      clock.advance(1);
      await beat();
      expect((await status(order)).statusCode).toBe(404);
      expect(await store.openOrders(new Date(0), clock.now(), 50)).toEqual({
        received: [],
        claimed: [],
      });
      expect(await store.order(order.orderId, new Date(0), clock.now())).toBeUndefined();
    });

    it('a late answer from the hub changes nothing and is told why; after the purge it is not found', async () => {
      const order = await placed();
      await claim(order.orderId);
      clock.advance(12 * HOUR);
      // The hub comes back after a crash and answers what it had.
      const late = await answer(order.orderId);
      expect([late.statusCode, code(late)]).toEqual([409, 'ORDER_CLOSED_UNANSWERED']);
      const again = await claim(order.orderId);
      expect([again.statusCode, code(again)]).toEqual([409, 'ORDER_CLOSED_UNANSWERED']);
      expect(await view(order)).toMatchObject({
        status: 'EXPIRED',
        refusedReason: UNCONFIRMED_MESSAGE,
      });
      clock.advance(24 * HOUR);
      await beat();
      const gone = await answer(order.orderId);
      expect([gone.statusCode, code(gone)]).toEqual([404, 'ORDER_NOT_FOUND']);
    });

    it('an answer in time still wins, and an order never claimed still reads as not picked up', async () => {
      const kept = await placed(pickup(1));
      const missed = await placed(pickup(2));
      await claim(kept.orderId);
      clock.advance(5 * 60_000);
      expect(await view(missed)).toMatchObject({ status: 'EXPIRED', refusedReason: null });
      clock.advance(12 * HOUR - 5 * 60_000 - 1);
      expect((await answer(kept.orderId)).statusCode).toBe(200);
      clock.advance(HOUR);
      expect((await view(kept)).status).toBe('ACCEPTED');
      const late = await answer(missed.orderId);
      expect([late.statusCode, code(late)]).toEqual([409, 'ORDER_NOT_CLAIMED']);
    });

    it('the stale time is a setting', async () => {
      await start({ claimedStaleMs: HOUR });
      const order = await placed();
      await claim(order.orderId);
      clock.advance(HOUR - 1);
      expect((await view(order)).status).toBe('CLAIMED');
      clock.advance(1);
      expect((await view(order)).refusedReason).toBe(UNCONFIRMED_MESSAGE);
    });

    it('the sweep closes and forgets by itself when the hub never comes back', async () => {
      const held = await placed(pickup(1));
      await claim(held.orderId);
      // Placed just before the hub went away; nobody ever reads it again.
      const untaken = await placed(pickup(2));
      clock.advance(12 * HOUR);
      expect(await sweepOrders(store, clock)).toEqual({ closed: 2, forgotten: 0 });
      clock.advance(24 * HOUR);
      expect(await sweepOrders(store, clock)).toEqual({ closed: 0, forgotten: 2 });
      expect(await store.order(held.orderId, new Date(0), clock.now())).toBeUndefined();
      expect(await store.order(untaken.orderId, new Date(0), clock.now())).toBeUndefined();
    });
  });

  describe('one order waiting per phone number', () => {
    it('a second order from the same number waits until the shop has answered the first', async () => {
      const key = systemIdGen.next();
      const first = await placed(pickup(), key);
      const second = await place(pickup(), systemIdGen.next(), '198.51.100.40');
      expect([second.statusCode, code(second)]).toEqual([409, 'ORDER_ALREADY_WAITING']);
      expect(second.json<{ error: { message: string } }>().error.message).toBe(
        'You already have an order waiting. Call the shop at 555-0100 to change it.',
      );
      // The number is never echoed back.
      expect(second.body).not.toContain(phoneOf(0));
      // The same press again is still answered with its order.
      expect((await placed(pickup(), key)).orderId).toBe(first.orderId);
      // Another number is not affected.
      await placed(pickup(1));
      // Still waiting while the hub holds it; free once the shop has answered.
      await claim(first.orderId);
      expect((await place(pickup())).statusCode).toBe(409);
      await answer(first.orderId);
      await placed(pickup());
    });

    it('an order the shop never took frees the number when it expires', async () => {
      await placed();
      clock.advance(5 * 60_000);
      await beat();
      await placed();
    });

    it('says to call the shop without a number when the shop has none on file', async () => {
      await start({}, null);
      await placed();
      const second = await place(pickup());
      expect(second.json<{ error: { message: string } }>().error.message).toBe(
        'You already have an order waiting. Call the shop to change it.',
      );
    });

    it('the number of waiting orders per phone is a setting', async () => {
      await start({ maxWaitingPerPhone: 2 });
      await placed();
      await placed();
      expect(code(await place(pickup()))).toBe('ORDER_ALREADY_WAITING');
    });
  });

  describe('limits per IPv6 network', () => {
    it('a /48 is limited as well as each /64 in it; another /48 and IPv4 are not affected', async () => {
      await start({ maxWaiting: 1000 });
      let n = 0;
      const from = (ip: string) => place(pickup((n += 1)), systemIdGen.next(), ip);
      for (let i = 0; i < 6; i++)
        expect((await from(`2001:db8:1:1::${String(i + 1)}`)).statusCode).toBe(201);
      // The /64 is full...
      expect((await from('2001:db8:1:1::99')).statusCode).toBe(429);
      // ...the next /64 of the same /48 takes six more, and then the /48 is full.
      for (let i = 0; i < 6; i++)
        expect((await from(`2001:db8:1:2::${String(i + 1)}`)).statusCode).toBe(201);
      const wide = await from('2001:db8:1:3::1');
      expect([wide.statusCode, code(wide)]).toEqual([429, 'TOO_MANY_REQUESTS']);
      expect((await from('2001:db8:2:1::1')).statusCode).toBe(201);
      expect((await from('198.51.100.50')).statusCode).toBe(201);
      // A minute later the /48 has room again.
      clock.advance(61_000);
      await beat();
      expect((await from('2001:db8:1:3::1')).statusCode).toBe(201);
    });

    it('quotes too, with their own limits; both are settings', async () => {
      await start({ quotesPerMinute: 2, quotesPerMinutePer48: 3 });
      const quote = (ip: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/quote',
          remoteAddress: ip,
          payload: { cart, fulfillmentType: 'PICKUP' },
        });
      expect((await quote('2001:db8:5:1::1')).statusCode).toBe(200);
      expect((await quote('2001:db8:5:1::2')).statusCode).toBe(200);
      expect((await quote('2001:db8:5:1::3')).statusCode).toBe(429);
      expect((await quote('2001:db8:5:2::1')).statusCode).toBe(200);
      expect((await quote('2001:db8:5:3::1')).statusCode).toBe(429);
    });

    it('a refused request uses up nothing', async () => {
      await start({ ordersPerMinute: 1, ordersPerMinutePer48: 2, maxWaiting: 1000 });
      expect((await place(pickup(1), undefined, '2001:db8:9:1::1')).statusCode).toBe(201);
      // Refused by its /64: does not count against the /48.
      expect((await place(pickup(2), undefined, '2001:db8:9:1::2')).statusCode).toBe(429);
      expect((await place(pickup(3), undefined, '2001:db8:9:2::1')).statusCode).toBe(201);
      expect((await place(pickup(4), undefined, '2001:db8:9:3::1')).statusCode).toBe(429);
    });

    it('every spelling of an address is one key; IPv4 as a dual-stack listener reports it is IPv4', () => {
      expect(addressKey('2001:DB8:0:1::5')).toBe(
        addressKey('2001:0db8:0000:0001:0000:0000:0000:0007'),
      );
      expect(addressKey('2001:db8:0:1::5')).toBe('2001:db8:0:1');
      expect(ipv6Prefix('2001:db8:abcd:12::1', 3)).toBe('2001:db8:abcd');
      expect(ipv6Prefix('::1', 3)).toBe('0:0:0');
      expect(ipv6Prefix('198.51.100.7', 3)).toBeUndefined();
      expect(addressKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
      expect(ipv6Prefix('::ffff:198.51.100.7', 3)).toBeUndefined();
      expect(addressKey('198.51.100.7')).toBe('198.51.100.7');
    });

    it('a mapped IPv4 address shares the limit of that address only', async () => {
      await start({ maxWaiting: 1000 });
      for (let i = 0; i < 3; i++)
        expect((await place(pickup(i + 1), undefined, '::ffff:198.51.100.60')).statusCode).toBe(
          201,
        );
      for (let i = 0; i < 3; i++)
        expect((await place(pickup(i + 10), undefined, '198.51.100.60')).statusCode).toBe(201);
      expect((await place(pickup(20), undefined, '198.51.100.60')).statusCode).toBe(429);
      expect((await place(pickup(21), undefined, '::ffff:198.51.100.61')).statusCode).toBe(201);
    });
  });
});
