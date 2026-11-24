import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  MenuDocumentSchema,
  OnlineOrderPlacedSchema,
  OnlineOrderStatusViewSchema,
  type OnlineOrderRequest,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  buildOrderingApp,
  PhoneLimitReached,
  UNCONFIRMED_MESSAGE,
  type StoredOrder,
} from '@cassidys/ordering';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { migrateOrdering, pgOrderingStore } from '../src/pg-store';

/**
 * M8-T01b: the ordering service's PostgreSQL store. It must behave exactly as the in-memory
 * one the service's tests run on, and keep its promises when two requests arrive together:
 * one order per key, a claim only inside the time limit, an answer only once.
 */
const base = testDatabaseBaseUrl();
const HUB_KEY = 'hub-key-for-tests-0123456789abcdef';

describe.skipIf(!base)('ordering service PostgreSQL store (M8-T01b)', () => {
  let pool: pg.Pool;
  const clock = fakeClock('2026-11-10T22:00:00Z');
  const document = MenuDocumentSchema.parse(placeholderMenuInput('loc_test'));
  const item = document.items.find((i) => i.modifierGroupIds.length === 0);
  const request: OnlineOrderRequest = {
    cart: {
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
    },
    fulfillment: { type: 'PICKUP' },
    customer: { name: 'Pat Example', phone: '+15035550100' },
    payment: 'AT_PICKUP',
    expectedTotalCents: 500,
  };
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
    request,
    result: null,
    ...over,
  });
  const menu = (version: number, versionId = systemIdGen.next()) => ({
    versionId,
    version,
    publishedAt: '2026-11-10T18:00:00.000Z',
    storeName: "Cassidy's Pizza",
    phone: '555-0100',
    timeZone: 'America/Los_Angeles',
    document,
  });
  const store = () => pgOrderingStore(pool);
  const cutoff = (ms = 5 * 60_000) => new Date(clock.nowMs() - ms);

  beforeAll(async () => {
    pool = new pg.Pool({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_ordering'),
      max: 6,
    });
    await pool.query(
      'DROP TABLE IF EXISTS ordering_orders, ordering_menu, ordering_heartbeat, ordering_schema',
    );
    await migrateOrdering(pool);
  });
  beforeEach(async () => {
    clock.set('2026-11-10T22:00:00Z');
    await pool.query('TRUNCATE ordering_orders, ordering_menu, ordering_heartbeat');
  });
  afterAll(async () => {
    await pool.end();
  });

  it('setting up twice changes nothing', async () => {
    await store().saveMenu(menu(1));
    await migrateOrdering(pool);
    await migrateOrdering(pool);
    expect((await store().menu())?.version).toBe(1);
  });

  it('keeps the newest menu and the newest heartbeat', async () => {
    const s = store();
    expect(await s.menu()).toBeUndefined();
    expect(await s.heartbeat()).toBeUndefined();
    const second = menu(2);
    expect(await s.saveMenu(second)).toBe(true);
    expect(await s.saveMenu(menu(1))).toBe(false);
    expect((await s.menu())?.versionId).toBe(second.versionId);
    expect((await s.menu())?.document.items.length).toBe(document.items.length);
    expect(await s.saveMenu(menu(3))).toBe(true);
    expect((await s.menu())?.version).toBe(3);

    const now = clock.now();
    await s.saveHeartbeat({ at: now, accepting: true, delivery: true, texts: true });
    await s.saveHeartbeat({
      at: new Date(now.getTime() - 1000),
      accepting: false,
      delivery: false,
      texts: false,
    });
    expect(await s.heartbeat()).toEqual({ at: now, accepting: true, delivery: true, texts: true });
    // M8-T07b: whether the shop can text is kept with the rest, and a newer word replaces it.
    const later = new Date(now.getTime() + 1000);
    await s.saveHeartbeat({ at: later, accepting: true, delivery: true, texts: false });
    expect(await s.heartbeat()).toEqual({
      at: later,
      accepting: true,
      delivery: true,
      texts: false,
    });
  });

  it('a database made before order texts gains the column: the shop cannot text until its hub says so (M8-T07b)', async () => {
    await pool.query('DROP TABLE ordering_heartbeat');
    await pool.query(`
      CREATE TABLE ordering_heartbeat (
        only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
        at timestamptz NOT NULL,
        accepting boolean NOT NULL,
        delivery boolean NOT NULL
      )`);
    const now = clock.now();
    await pool.query(
      'INSERT INTO ordering_heartbeat (at, accepting, delivery) VALUES ($1, true, true)',
      [now],
    );
    await migrateOrdering(pool);
    const s = store();
    expect(await s.heartbeat()).toEqual({ at: now, accepting: true, delivery: true, texts: false });
    const later = new Date(now.getTime() + 1000);
    await s.saveHeartbeat({ at: later, accepting: true, delivery: true, texts: true });
    expect((await s.heartbeat())?.texts).toBe(true);
  });

  it('stores an order as it was given, once per key, also when two copies arrive together', async () => {
    const s = store();
    const first = order();
    const twin = order({ keyHash: first.keyHash });
    const both = await Promise.all([s.createOrder(first), s.createOrder(twin)]);
    expect(both.filter((b) => b.created)).toHaveLength(1);
    expect(new Set(both.map((b) => b.order.id)).size).toBe(1);
    const kept = both[0].order.id;
    const read = await s.order(kept, cutoff(), clock.now());
    expect(read).toEqual({ ...(kept === first.id ? first : twin) });
    expect((await s.orderByKey(first.keyHash))?.id).toBe(kept);
    expect(await s.orderByKey('nobody')).toBeUndefined();
    expect(await s.order(systemIdGen.next(), cutoff(), clock.now())).toBeUndefined();
  });

  it('lists what the hub must take and what it holds, each oldest first and capped on its own', async () => {
    const s = store();
    const made: StoredOrder[] = [];
    for (let i = 0; i < 5; i++) {
      made.push(order({ receivedAt: new Date(clock.nowMs() + i * 1000) }));
      await s.createOrder(made[i]!);
    }
    await s.claimOrder(made[0]?.id ?? '', cutoff(), clock.now());
    await s.claimOrder(made[1]?.id ?? '', cutoff(), clock.now());
    const open = await s.openOrders(cutoff(), clock.now(), 2);
    expect(open.received.map((o) => o.id)).toEqual([made[2]?.id, made[3]?.id]);
    expect(open.claimed.map((o) => o.id)).toEqual([made[0]?.id, made[1]?.id]);
    // N-11 (S-2): the two the hub claimed still wait for the shop's answer.
    expect(await s.waiting(cutoff())).toBe(5);
  });

  it('counts as waiting what the shop has not answered: received or claimed; never answered, refused or expired (N-11)', async () => {
    const s = store();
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

  it('the whole service on it: with the cap at 2, claimed orders still count; an answer makes room (N-11)', async () => {
    const app = buildOrderingApp({
      store: pgOrderingStore(pool),
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
      ordersPerMinute: 1000,
      maxWaiting: 2,
    });
    await app.ready();
    const hub = { authorization: `Bearer ${HUB_KEY}` };
    await app.inject({ method: 'PUT', url: '/v1/hub/menu', headers: hub, payload: menu(1) });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    const total = (
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart: request.cart, fulfillmentType: 'PICKUP' },
      })
    ).json<{ totalCents: number }>().totalCents;
    let n = 0;
    const body = () => ({
      ...request,
      customer: { name: 'Pat Example', phone: `+1503555${String(3000 + (n += 1))}` },
      expectedTotalCents: total,
    });
    const place = (payload: object = body(), key: string = systemIdGen.next()) =>
      app.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'idempotency-key': key },
        payload,
      });
    const placed = async (payload?: object, key?: string) => {
      const res = await place(payload, key);
      expect(res.statusCode).toBe(201);
      return OnlineOrderPlacedSchema.parse(res.json());
    };
    const busy = async () => {
      const res = await place();
      expect([res.statusCode, res.json<{ error: { code: string } }>().error.code]).toEqual([
        503,
        'SHOP_BUSY',
      ]);
    };
    const claim = async (id: string) => {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/hub/orders/${id}/claim`,
        headers: hub,
      });
      expect(res.statusCode).toBe(200);
    };
    const firstBody = body();
    const firstKey = systemIdGen.next();
    const a = await placed(firstBody, firstKey);
    const b = await placed();
    await claim(a.orderId);
    await claim(b.orderId);
    await busy();
    // The same press again at the cap: the same order, not refused, not counted again.
    expect((await placed(firstBody, firstKey)).orderId).toBe(a.orderId);
    const answered = await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${b.orderId}/result`,
      headers: hub,
      payload: { outcome: 'REFUSED', reason: 'The shop could not take this order.' },
    });
    expect(answered.statusCode).toBe(200);
    await placed();
    await busy();
    await app.close();
  });

  it('claims only inside the time limit, in one step: a late claim expires the order instead', async () => {
    const s = store();
    const fresh = order();
    const stale = order({ receivedAt: new Date(clock.nowMs() - 5 * 60_000) });
    await s.createOrder(fresh);
    await s.createOrder(stale);
    expect((await s.claimOrder(stale.id, cutoff(), clock.now()))?.status).toBe('EXPIRED');
    expect((await s.claimOrder(stale.id, cutoff(), clock.now()))?.closedAt).toEqual(clock.now());
    expect((await s.claimOrder(fresh.id, cutoff(), clock.now()))?.status).toBe('CLAIMED');
    // Claiming again is fine; a claimed order never expires.
    clock.advance(60 * 60_000);
    expect((await s.claimOrder(fresh.id, cutoff(), clock.now()))?.status).toBe('CLAIMED');
    expect((await s.order(fresh.id, cutoff(), clock.now()))?.status).toBe('CLAIMED');
    expect(await s.claimOrder(systemIdGen.next(), cutoff(), clock.now())).toBeUndefined();
    // Reading also expires what is past its time, and "waiting" never counts those.
    const forgotten = order({ receivedAt: new Date(clock.nowMs() - 6 * 60_000) });
    await s.createOrder(forgotten);
    // N-11 (S-2): only `fresh`, claimed and not answered yet, still waits for the shop.
    expect(await s.waiting(cutoff())).toBe(1);
    expect((await s.order(forgotten.id, cutoff(), clock.now()))?.status).toBe('EXPIRED');
    expect((await s.openOrders(cutoff(), clock.now(), 50)).received).toEqual([]);
  });

  it('takes one answer, on a claimed order only; two answers at once leave one', async () => {
    const s = store();
    const o = order();
    await s.createOrder(o);
    const accepted = {
      outcome: 'ACCEPTED',
      hubOrderId: '019a4b2c-0000-7000-8000-0000000000b1',
      displayNumber: 41,
      totalCents: 525,
    } as const;
    const refused = { outcome: 'REFUSED', reason: 'No dough' } as const;
    // Not claimed: nothing changes.
    expect((await s.settleOrder(o.id, accepted, clock.now()))?.status).toBe('RECEIVED');
    await s.claimOrder(o.id, cutoff(), clock.now());
    const [a, b] = await Promise.all([
      s.settleOrder(o.id, accepted, clock.now()),
      s.settleOrder(o.id, refused, clock.now()),
    ]);
    const final = await s.order(o.id, cutoff(), clock.now());
    expect(['ACCEPTED', 'REFUSED']).toContain(final?.status);
    expect(final?.result?.outcome).toBe(final?.status);
    expect(final?.closedAt).toEqual(clock.now());
    // Both callers are shown the same, final order.
    expect(a?.status).toBe(final?.status === a?.status ? a?.status : final?.status);
    expect([a?.status, b?.status].every((st) => st === 'ACCEPTED' || st === 'REFUSED')).toBe(true);
    // An answered order cannot be claimed again.
    expect((await s.claimOrder(o.id, cutoff(), clock.now()))?.status).toBe(final?.status);
    expect(await s.settleOrder(systemIdGen.next(), refused, clock.now())).toBeUndefined();
  });

  it('forgets closed orders, and their key, after the keeping time; never open ones', async () => {
    const s = store();
    const closed = order();
    const open = order();
    await s.createOrder(closed);
    await s.createOrder(open);
    await s.claimOrder(closed.id, cutoff(), clock.now());
    await s.claimOrder(open.id, cutoff(), clock.now());
    await s.settleOrder(closed.id, { outcome: 'REFUSED', reason: 'No dough' }, clock.now());
    expect(await s.purgeClosedBefore(new Date(clock.nowMs() - 1))).toBe(0);
    clock.advance(24 * 60 * 60_000);
    expect(await s.purgeClosedBefore(new Date(clock.nowMs() - 24 * 60 * 60_000))).toBe(1);
    expect(await s.order(closed.id, new Date(0), clock.now())).toBeUndefined();
    expect(await s.orderByKey(closed.keyHash)).toBeUndefined();
    expect((await s.order(open.id, new Date(0), clock.now()))?.status).toBe('CLAIMED');
    // No customer data is left behind for the forgotten order.
    const left = await pool.query('SELECT request::text AS r FROM ordering_orders');
    expect(left.rows).toHaveLength(1);
  });

  it('closes what can no longer be answered, in one step, and keeps when it was claimed (w87)', async () => {
    const s = store();
    const untaken = order({ receivedAt: new Date(clock.nowMs() - 5 * 60_000) });
    const fresh = order();
    const held = order();
    await s.createOrder(untaken);
    await s.createOrder(fresh);
    await s.createOrder(held);
    await s.claimOrder(held.id, cutoff(), clock.now());
    // Read by key: reading by id would expire the untaken one on the way.
    const claimedAt = (await s.orderByKey(held.keyHash))?.claimedAt;
    expect(claimedAt).toEqual(clock.now());
    const stale = (ms: number) => new Date(clock.nowMs() - ms);
    expect(await s.closeOverdue(cutoff(), stale(12 * 60 * 60_000), clock.now())).toBe(1);
    clock.advance(12 * 60 * 60_000 - 1);
    expect(await s.closeOverdue(new Date(0), stale(12 * 60 * 60_000), clock.now())).toBe(0);
    clock.advance(1);
    expect(await s.closeOverdue(new Date(0), stale(12 * 60 * 60_000), clock.now())).toBe(1);
    const closed = await s.order(held.id, new Date(0), clock.now());
    expect(closed).toMatchObject({ status: 'EXPIRED', claimedAt, closedAt: clock.now() });
    expect((await s.order(untaken.id, new Date(0), clock.now()))?.claimedAt).toBeNull();
    // An answer after that changes nothing.
    const late = await s.settleOrder(held.id, { outcome: 'REFUSED', reason: 'x' }, clock.now());
    expect(late?.status).toBe('EXPIRED');
    expect(late?.result).toBeNull();
    // Forgotten on the usual schedule.
    clock.advance(24 * 60 * 60_000);
    expect(await s.purgeClosedBefore(stale(24 * 60 * 60_000))).toBe(2);
    expect((await s.order(fresh.id, new Date(0), clock.now()))?.status).toBe('RECEIVED');
  });

  it('counts the orders waiting under one phone hash (w87)', async () => {
    const s = store();
    const mine = (over: Partial<StoredOrder> = {}) => order({ phoneHash: 'h1', ...over });
    const waiting = mine();
    const held = mine();
    const old = mine({ receivedAt: new Date(clock.nowMs() - 5 * 60_000) });
    const answered = mine();
    for (const o of [waiting, held, old, answered, order({ phoneHash: 'h2' })])
      await s.createOrder(o);
    await s.claimOrder(held.id, cutoff(), clock.now());
    await s.claimOrder(answered.id, cutoff(), clock.now());
    await s.settleOrder(answered.id, { outcome: 'REFUSED', reason: 'x' }, clock.now());
    expect(await s.waitingForPhone('h1', cutoff())).toBe(2);
    expect(await s.waitingForPhone('h2', cutoff())).toBe(1);
    expect(await s.waitingForPhone('h3', cutoff())).toBe(0);
    expect((await s.orderByKey(waiting.keyHash))?.phoneHash).toBe('h1');
  });

  it('counts and saves in one step: two orders under one phone at once, one gets in (A6 3a)', async () => {
    const s = store();
    const limit = { max: 1, cutoff: cutoff() };
    for (let round = 0; round < 10; round++) {
      const phoneHash = `race-${String(round)}`;
      const results = await Promise.allSettled([
        s.createOrder(order({ phoneHash }), limit),
        s.createOrder(order({ phoneHash }), limit),
        s.createOrder(order({ phoneHash }), limit),
      ]);
      const made = results.filter((r) => r.status === 'fulfilled');
      expect(made, `round ${String(round)}`).toHaveLength(1);
      for (const r of results)
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(PhoneLimitReached);
      expect(await s.waitingForPhone(phoneHash, cutoff())).toBe(1);
    }
    // A repeat of a stored press is still answered, at the limit or not.
    const first = order({ phoneHash: 'again' });
    await s.createOrder(first, limit);
    expect(await s.createOrder({ ...first, id: systemIdGen.next() }, limit)).toMatchObject({
      created: false,
      order: { id: first.id },
    });
    // A higher limit lets that many in; an order with no phone hash is never limited.
    const two = { max: 2, cutoff: cutoff() };
    const pair = await Promise.allSettled([
      s.createOrder(order({ phoneHash: 'two' }), two),
      s.createOrder(order({ phoneHash: 'two' }), two),
      s.createOrder(order({ phoneHash: 'two' }), two),
    ]);
    expect(pair.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect((await s.createOrder(order(), limit)).created).toBe(true);
    expect((await s.createOrder(order(), limit)).created).toBe(true);
  });

  it('the whole service on it: two presses from one phone at once make one order (A6 3a)', async () => {
    const app = buildOrderingApp({
      store: pgOrderingStore(pool),
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
    });
    await app.ready();
    const hub = { authorization: `Bearer ${HUB_KEY}` };
    await app.inject({ method: 'PUT', url: '/v1/hub/menu', headers: hub, payload: menu(1) });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    const total = (
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart: request.cart, fulfillmentType: 'PICKUP' },
      })
    ).json<{ totalCents: number }>().totalCents;
    for (let round = 0; round < 5; round++) {
      const customer = { name: 'Pat Example', phone: `+1503555${String(4000 + round)}` };
      const press = (ip: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/orders',
          headers: { 'idempotency-key': systemIdGen.next() },
          remoteAddress: ip,
          payload: { ...request, customer, expectedTotalCents: total },
        });
      const both = await Promise.all([press('203.0.113.50'), press('203.0.113.51')]);
      expect(both.map((r) => r.statusCode).sort(), `round ${String(round)}`).toEqual([201, 409]);
    }
    await app.close();
  });

  it('a database made before claim times gains them; an old claimed order counts from when it came in (w87)', async () => {
    const s = store();
    const held = order({ receivedAt: new Date(clock.nowMs() - 13 * 60 * 60_000) });
    await s.createOrder(held);
    await pool.query(
      `UPDATE ordering_orders SET status = 'CLAIMED', claimed_at = NULL WHERE id = $1`,
      [held.id],
    );
    await pool.query('ALTER TABLE ordering_orders DROP COLUMN phone_hash');
    await migrateOrdering(pool);
    expect(
      await s.closeOverdue(new Date(0), new Date(clock.nowMs() - 12 * 60 * 60_000), clock.now()),
    ).toBe(1);
    expect(await s.order(held.id, new Date(0), clock.now())).toMatchObject({
      status: 'EXPIRED',
      claimedAt: held.receivedAt,
      phoneHash: null,
    });
    const versions = await pool.query<{ version: number }>(
      'SELECT version FROM ordering_schema ORDER BY version',
    );
    // 4: AI phone orders (M7-T13).
    expect(versions.rows.map((r) => r.version)).toEqual([1, 2, 3, 4]);
  });

  it('the whole service on it: an order the hub never answers is closed and a late answer is refused (w87)', async () => {
    const app = buildOrderingApp({
      store: pgOrderingStore(pool),
      clock,
      ids: systemIdGen,
      hubKey: HUB_KEY,
    });
    await app.ready();
    const hub = { authorization: `Bearer ${HUB_KEY}` };
    await app.inject({ method: 'PUT', url: '/v1/hub/menu', headers: hub, payload: menu(1) });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    const total = (
      await app.inject({
        method: 'POST',
        url: '/v1/quote',
        payload: { cart: request.cart, fulfillmentType: 'PICKUP' },
      })
    ).json<{ totalCents: number }>().totalCents;
    const place = () =>
      app.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'idempotency-key': systemIdGen.next() },
        payload: { ...request, expectedTotalCents: total },
      });
    const placed = OnlineOrderPlacedSchema.parse((await place()).json());
    // One order waiting per number, on this store too.
    const second = await place();
    expect(second.json<{ error: { code: string } }>().error.code).toBe('ORDER_ALREADY_WAITING');
    await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${placed.orderId}/claim`,
      headers: hub,
    });
    clock.advance(12 * 60 * 60_000);
    const status = await app.inject({
      method: 'GET',
      url: `/v1/orders/${placed.orderId}`,
      headers: { 'x-order-token': placed.statusToken },
    });
    expect(OnlineOrderStatusViewSchema.parse(status.json())).toMatchObject({
      status: 'EXPIRED',
      refusedReason: UNCONFIRMED_MESSAGE,
    });
    const late = await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${placed.orderId}/result`,
      headers: hub,
      payload: {
        outcome: 'ACCEPTED',
        hubOrderId: placed.orderId,
        displayNumber: 7,
        totalCents: total,
      },
    });
    expect([late.statusCode, late.json<{ error: { code: string } }>().error.code]).toEqual([
      409,
      'ORDER_CLOSED_UNANSWERED',
    ]);
    await app.close();
  });

  it('the whole service runs on it: order, hub hand-off, status, and a restart in between', async () => {
    const start = () =>
      buildOrderingApp({ store: pgOrderingStore(pool), clock, ids: systemIdGen, hubKey: HUB_KEY });
    const hub = { authorization: `Bearer ${HUB_KEY}` };
    let app = start();
    await app.ready();
    await app.inject({ method: 'PUT', url: '/v1/hub/menu', headers: hub, payload: menu(1) });
    await app.inject({
      method: 'POST',
      url: '/v1/hub/heartbeat',
      headers: hub,
      payload: { accepting: true },
    });
    const quote = await app.inject({
      method: 'POST',
      url: '/v1/quote',
      payload: { cart: request.cart, fulfillmentType: 'PICKUP' },
    });
    const total = quote.json<{ totalCents: number }>().totalCents;
    const key = systemIdGen.next();
    const place = () =>
      app.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { 'idempotency-key': key },
        payload: { ...request, expectedTotalCents: total },
      });
    const placed = OnlineOrderPlacedSchema.parse((await place()).json());

    // The service restarts (a deploy): the menu, the order and its status link are all still there.
    await app.close();
    app = start();
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/v1/store' })).json()).toMatchObject({
      accepting: true,
    });
    expect(OnlineOrderPlacedSchema.parse((await place()).json())).toEqual(placed);
    const listed = (await app.inject({ method: 'GET', url: '/v1/hub/orders', headers: hub })).json<{
      orders: { id: string }[];
    }>().orders;
    expect(listed.map((o) => o.id)).toEqual([placed.orderId]);
    await app.inject({
      method: 'POST',
      url: `/v1/hub/orders/${placed.orderId}/claim`,
      headers: hub,
    });
    const answer = {
      outcome: 'ACCEPTED',
      hubOrderId: placed.orderId,
      displayNumber: 7,
      totalCents: total,
    };
    const done = () =>
      app.inject({
        method: 'POST',
        url: `/v1/hub/orders/${placed.orderId}/result`,
        headers: hub,
        payload: answer,
      });
    expect((await done()).statusCode).toBe(200);
    // The same answer again after a lost reply is still fine (the stored copy is compared by
    // its fields, whatever order the database keeps them in).
    expect((await done()).statusCode).toBe(200);
    const status = await app.inject({
      method: 'GET',
      url: `/v1/orders/${placed.orderId}`,
      headers: { 'x-order-token': placed.statusToken },
    });
    expect(OnlineOrderStatusViewSchema.parse(status.json())).toMatchObject({
      status: 'ACCEPTED',
      displayNumber: 7,
      totalCents: total,
    });
    await app.close();
  });
});
