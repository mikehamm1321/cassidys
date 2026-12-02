import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MenuDocumentSchema,
  OnlineOrderPlacedSchema,
  type MenuDocument,
  type OnlineOrderPlaced,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { fakeClock, placeholderMenuInput } from '@cassidys/testing';
import {
  buildOrderingApp,
  memoryOrderingStore,
  type OrderingStore,
  type StoredOrder,
} from '../src/index';

/**
 * N-11 (review finding S-2): the shop-wide cap on waiting orders ("at most 40 orders may
 * wait for the shop") counts every order the shop has not answered yet, also the ones the
 * hub has already claimed. The hub claims each order within seconds, so a cap that counted
 * only unclaimed orders never applied while the hub was running. An order that was
 * answered, refused, has expired or was closed unanswered stops counting, so the cap can
 * never stay shut.
 */
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';
const hub = { authorization: `Bearer ${HUB_KEY}` };

describe('the waiting cap counts what really waits (N-11)', () => {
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
  let n = 0;
  /** Each order from its own phone number, so the one-per-number rule stays out of the way. */
  const body = (phone = `+1503555${String(2000 + (n += 1))}`) => ({
    cart,
    fulfillment: { type: 'PICKUP' },
    customer: { name: 'Pat Example', phone },
    payment: 'AT_PICKUP',
    expectedTotalCents: total,
  });
  const place = (payload: object = body(), key: string = systemIdGen.next()) =>
    app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: { 'idempotency-key': key },
      payload,
    });
  const placed = async (payload?: object, key?: string): Promise<OnlineOrderPlaced> => {
    const res = await place(payload, key);
    expect(res.statusCode).toBe(201);
    return OnlineOrderPlacedSchema.parse(res.json());
  };
  const claim = async (id: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${id}/claim`,
      headers: hub,
    });
    expect(res.statusCode).toBe(200);
  };
  const answer = async (id: string, payload: object) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${id}/result`,
      headers: hub,
      payload,
    });
    expect(res.statusCode).toBe(200);
  };
  const accept = (id: string) =>
    answer(id, {
      outcome: 'ACCEPTED',
      hubOrderId: id,
      displayNumber: 7,
      totalCents: total,
    });
  const refuse = (id: string) =>
    answer(id, { outcome: 'REFUSED', reason: 'The shop could not take this order.' });
  const busy = (res: Awaited<ReturnType<typeof place>>) => {
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string; message: string } }>().error).toMatchObject({
      code: 'SHOP_BUSY',
      message:
        'The shop has a lot of online orders waiting. Please try again in a few minutes, or call.',
    });
  };

  /** The hub's heartbeat again: a clock moved past a minute must not read as a lost hub. */
  const beat = () =>
    app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
  const start = async (options: { claimedStaleMs?: number } = {}) => {
    await app.close();
    app = buildOrderingApp({
      store,
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      ordersPerMinute: 1000,
      maxWaiting: 2,
      ...options,
    });
    await app.ready();
  };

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
    total = (
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart, fulfillmentType: 'PICKUP' },
      })
    ).json<{ totalCents: number }>().totalCents;
    await start();
  });
  afterEach(async () => {
    await app.close();
  });

  it('orders the hub has claimed still count: with the cap at 2, a third is asked to call', async () => {
    const a = await placed();
    const b = await placed();
    await claim(a.orderId);
    await claim(b.orderId);
    busy(await place());
    // One answered: there is room for exactly one more.
    await accept(a.orderId);
    await placed();
    busy(await place());
  });

  it('a refusal frees a place as an acceptance does; answering two makes room for two', async () => {
    const a = await placed();
    const b = await placed();
    await claim(a.orderId);
    await claim(b.orderId);
    busy(await place());
    await refuse(a.orderId);
    await accept(b.orderId);
    await placed();
    await placed();
    busy(await place());
  });

  it('one claimed and one not yet claimed both count', async () => {
    const a = await placed();
    await placed();
    await claim(a.orderId);
    busy(await place());
  });

  it('an order the hub never took expires and stops counting', async () => {
    await placed();
    await placed();
    busy(await place());
    clock.advance(5 * 60_000);
    await beat();
    await placed();
  });

  it('a claimed order the hub never answered is closed after its stale time and stops counting', async () => {
    await start({ claimedStaleMs: 60 * 60_000 });
    const a = await placed();
    const b = await placed();
    await claim(a.orderId);
    await claim(b.orderId);
    clock.advance(60 * 60_000 - 1);
    await beat();
    busy(await place());
    clock.advance(1);
    await placed();
  });

  it('the same press again at the cap is the same order, not a new one and not refused', async () => {
    const key = systemIdGen.next();
    const first = body();
    const a = await placed(first, key);
    const b = await placed();
    await claim(a.orderId);
    await claim(b.orderId);
    const same = (p: OnlineOrderPlaced) => ({ orderId: p.orderId, statusToken: p.statusToken });
    // At the cap: the repeat is answered as it was (same order, same secret).
    expect(same(await placed(first, key))).toEqual(same(a));
    // And counted once: one answer frees one place.
    await accept(b.orderId);
    expect(same(await placed(first, key))).toEqual(same(a));
    await placed();
    busy(await place());
  });
});

describe('the stores count waiting orders as the cap needs (N-11, memory store)', () => {
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const cutoff = () => new Date(clock.nowMs() - 5 * 60_000);
  const order = (over: Partial<StoredOrder> = {}): StoredOrder => ({
    id: systemIdGen.next(),
    keyHash: systemIdGen.next(),
    bodyHash: 'b'.repeat(64),
    receivedAt: clock.now(),
    claimedAt: null,
    closedAt: null,
    phoneHash: null,
    status: 'RECEIVED',
    menuVersionId: '019a4b2c-0000-7000-8000-00000000aa01',
    quotedTotalCents: 500,
    request: {
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Pat', phone: '+15035550100' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 500,
    },
    result: null,
    ...over,
  });

  it('received and claimed count; answered, refused and expired do not', async () => {
    clock.set('2026-11-10T22:00:00Z');
    const s = memoryOrderingStore();
    const made = [order(), order(), order(), order(), order()];
    for (const o of made) await s.createOrder(o);
    expect(await s.waiting(cutoff())).toBe(5);
    for (const o of made.slice(0, 4)) await s.claimOrder(o.id, cutoff(), clock.now());
    expect(await s.waiting(cutoff())).toBe(5);
    await s.settleOrder(
      made[0]?.id ?? '',
      { outcome: 'ACCEPTED', hubOrderId: made[0]?.id ?? '', displayNumber: 1, totalCents: 500 },
      clock.now(),
    );
    await s.settleOrder(made[1]?.id ?? '', { outcome: 'REFUSED', reason: 'no' }, clock.now());
    expect(await s.waiting(cutoff())).toBe(3);
    // The unclaimed one runs out of time; the two claimed ones still wait for an answer.
    clock.advance(5 * 60_000);
    expect(await s.waiting(cutoff())).toBe(2);
    // Closed unanswered (the hub's stale time): nothing waits any more.
    await s.closeOverdue(cutoff(), clock.now(), clock.now());
    expect(await s.waiting(cutoff())).toBe(0);
  });
});
