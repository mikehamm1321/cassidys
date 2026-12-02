import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CardAttentionSchema,
  CardCheckResultSchema,
  CardReaderStatusSchema,
  ReaderReleaseResultSchema,
  type CheckoutStatus,
  type OrderSnapshot,
  type PaymentOperationResult,
} from '@cassidys/contracts';
import {
  createDb,
  hashPin,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  StaffStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import {
  loginWithPin,
  refreshLogins,
  seedStaff,
  staffHeaders,
  type StaffFixture,
} from './helpers/staff';

/**
 * M6-T05a: card checkout over HTTP. The terminal sends only the order, the revision it
 * saw and its own attempt id; the hub computes the balance due, reserves it, drives the
 * reader, books the capture and reports a durable status. Stripe is a stateful fake.
 */
const base = testDatabaseBaseUrl();
const SANDBOX = {
  NODE_ENV: 'test',
  LOCATION_ID: 'card_routes',
  CARD_PAYMENTS: 'sandbox',
  STRIPE_RESTRICTED_KEY: 'rk_test_SyntheticCardRoutes', // secret-scan: allow
  STRIPE_ACCOUNT_ID: 'acct_SyntheticCardRoutes',
  STRIPE_TERMINAL_LOCATION_ID: 'tml_SyntheticCardRoutes',
  STRIPE_READER_ID: 'tmr_SyntheticCardRoutes',
};

/** One simulated reader shared by every checkout of this suite, like the real shop's. */
function reader() {
  let n = 0;
  const intents = new Map<string, { state: 'PENDING' | 'CAPTURED' | 'CANCELLED'; cents: number }>();
  let current: string | null = null;
  let action: 'IDLE' | 'WAITING' = 'IDLE';
  let failure: 'DECLINED' | null = null;
  const replies = new Map<string, PaymentOperationResult>();
  const knobs = {
    /** The reader's own cancel never gets an answer (the reader dropped offline). */
    failReaderCancel: false,
  };
  const intentOf = (ref: string): PaymentOperationResult => {
    const i = intents.get(ref);
    if (!i) throw new Error('unknown intent');
    return {
      kind: 'INTENT',
      reference: ref,
      state: i.state,
      receivedCents: i.state === 'CAPTURED' ? i.cents : 0,
    };
  };
  const readerOf = (ref: string): PaymentOperationResult => ({
    kind: 'READER',
    reference: ref,
    action: current === ref ? action : 'IDLE',
    failure: current === ref ? failure : null,
  });
  const transport: PaymentOperationTransport = {
    execute(command) {
      const saved = replies.get(command.key);
      if (saved) return Promise.resolve(saved);
      let result: PaymentOperationResult;
      const ref = command.reference;
      if (command.kind === 'CREATE') {
        n += 1;
        const created = `pi_routes${String(n)}`;
        intents.set(created, {
          state: 'PENDING',
          cents: command.intent.baseCents + command.intent.tipCents,
        });
        result = intentOf(created);
      } else if (ref === null) throw new Error('missing reference');
      else if (command.kind === 'PROCESS') {
        current = ref;
        action = 'WAITING';
        failure = null;
        result = readerOf(ref);
      } else if (command.kind === 'CANCEL_READER') {
        if (knobs.failReaderCancel) return Promise.reject(new Error('reader unreachable'));
        if (current === ref) action = 'IDLE';
        result = { kind: 'READER', reference: ref, action: 'IDLE', failure: null };
      } else if (command.kind === 'CANCEL_INTENT') {
        const i = intents.get(ref);
        if (i) i.state = 'CANCELLED';
        result = intentOf(ref);
      } else throw new Error(`unexpected ${command.kind}`);
      replies.set(command.key, result);
      return Promise.resolve(result);
    },
    observeIntent: (command) => Promise.resolve(intentOf(command.reference ?? '')),
    observeReader: (command) => Promise.resolve(readerOf(command.reference ?? '')),
    readerHealth: () => Promise.resolve({ status: 'ONLINE', busy: action === 'WAITING' }),
  };
  return {
    transport,
    knobs,
    /** The prompt left the reader by itself (it timed out, or the reader restarted). */
    clear() {
      action = 'IDLE';
    },
    tap(outcome: 'approve' | 'decline') {
      if (current === null || action !== 'WAITING') throw new Error('nothing waiting');
      action = 'IDLE';
      if (outcome === 'decline') failure = 'DECLINED';
      else {
        failure = null;
        const i = intents.get(current);
        if (i) i.state = 'CAPTURED';
      }
    },
  };
}

describe.skipIf(!base)('card checkout routes (M6-T05a)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cook: Record<string, string>;
  const sim = reader();
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_card_routes'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'card_routes',
        name: 'Card routes',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    app = buildApp({
      config: loadConfig(SANDBOX),
      db,
      clock,
      outbox: { enabled: false },
      payments: { transport: () => sim.transport, recovery: { enabled: false } },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cook = staffHeaders(token, staff.deviceToken);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  /** A sent pickup order the hub priced at `totalCents`. */
  async function order(totalCents = 2189, type: 'PICKUP' | 'DELIVERY' = 'PICKUP') {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: 'ACCEPTED',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-11',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    return id;
  }

  const post = (
    url: string,
    body: object,
    headers = staff.cashier.headers,
    key: string = systemIdGen.next(),
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const get = (url: string, headers = staff.cashier.headers) =>
    app.inject({ method: 'GET', url, headers });
  const advance = (id: string) => {
    if (!app.cards) throw new Error('cards off');
    return app.cards.gateway.advance(app.locationId, id);
  };

  it('tells terminals in health that this hub takes card payments', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.json<{ cardPayments: boolean }>().cardPayments).toBe(true);
    // The header light: any signed-in staff, never anonymous.
    const anonymous = await app.inject({ method: 'GET', url: '/v1/card-reader' });
    expect(anonymous.statusCode).toBe(401);
    const light = await app.inject({
      method: 'GET',
      url: '/v1/card-reader',
      headers: staff.cashier.headers,
    });
    expect(light.statusCode).toBe(200);
    expect(CardReaderStatusSchema.parse(light.json())).toMatchObject({ state: 'ONLINE' });
  });

  it('takes a counter card payment: hub-computed amount, decline, staff retry, one capture', async () => {
    const orderId = await order(2189);
    const attemptId = systemIdGen.next();
    const key = systemIdGen.next();
    const started = await post(
      '/v1/card-checkouts',
      { attemptId, orderId, expectedRevision: 1 },
      undefined,
      key,
    );
    expect(started.statusCode).toBe(201);
    expect(started.json<CheckoutStatus>()).toMatchObject({
      attemptId,
      orderId,
      phase: 'WAITING',
      baseCents: 2189,
      tipCents: 0,
      generation: 1,
    });
    // A lost reply retried with the same key answers the same, without a second attempt.
    const replay = await post(
      '/v1/card-checkouts',
      { attemptId, orderId, expectedRevision: 1 },
      undefined,
      key,
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.json<CheckoutStatus>().attemptId).toBe(attemptId);

    sim.tap('decline');
    expect(await advance(attemptId)).toMatchObject({ state: 'DECLINED' });
    const declined = (await get(`/v1/card-checkouts/${attemptId}`)).json<CheckoutStatus>();
    expect(declined).toMatchObject({ phase: 'DECLINED', canRetry: true, generation: 1 });
    // Stripe shows no action after a decline, but this payment still holds the reader:
    // the header light must say busy, or a second cashier would wait on READER_BUSY.
    const cards = app.cards;
    if (cards === undefined) throw new Error('card payments off');
    expect(await cards.gateway.readerHeld(cards.binding)).toBe(true);
    expect(
      await cards.gateway.readerHeld({ ...cards.binding, readerId: 'tmr_SomeOtherReader' }),
    ).toBe(false);

    const retried = await post(`/v1/card-checkouts/${attemptId}/retry`, { generation: 1 });
    expect(retried.statusCode).toBe(200);
    expect(retried.json<{ retried: boolean; status: CheckoutStatus }>()).toMatchObject({
      retried: true,
      status: { phase: 'WAITING', generation: 2 },
    });

    sim.tap('approve');
    expect(await advance(attemptId)).toMatchObject({ state: 'CAPTURED' });
    const list = (await get(`/v1/orders/${orderId}/card-checkouts`)).json<{
      checkouts: CheckoutStatus[];
    }>();
    expect(list.checkouts).toHaveLength(1);
    expect(list.checkouts[0]).toMatchObject({ attemptId, phase: 'CAPTURED', state: 'CAPTURED' });
    const payments = await db
      .selectFrom('payments')
      .select(['amount_cents', 'tip_cents', 'tender_type'])
      .where('order_id', '=', orderId)
      .execute();
    expect(payments).toEqual([{ amount_cents: 2189, tip_cents: 0, tender_type: 'CARD_PRESENT' }]);
    const paid = await db
      .selectFrom('orders')
      .select('payment_status')
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(paid.payment_status).toBe('PAID');
    // Nothing left to pay: a second checkout is refused before touching the reader.
    const again = await post('/v1/card-checkouts', {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 2,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: { code: string } }>().error.code).toMatch(
      /CARD_(NOTHING_DUE|ORDER_UNAVAILABLE)/,
    );
  });
  it('preserves a closed-day rollback as a nonretryable conflict', async () => {
    if (!app.cards) throw new Error('Missing fake gateway');
    const orderId = await order(2189);
    const spy = vi
      .spyOn(app.cards.gateway, 'start')
      .mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'PBD01' }));
    try {
      const response = await post('/v1/card-checkouts', {
        attemptId: systemIdGen.next(),
        orderId,
        expectedRevision: 1,
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'BUSINESS_DAY_CLOSED', retryable: false },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('cancels a waiting card payment and releases the order balance', async () => {
    const orderId = await order(1599);
    const attemptId = systemIdGen.next();
    expect(
      (await post('/v1/card-checkouts', { attemptId, orderId, expectedRevision: 1 })).statusCode,
    ).toBe(201);
    const cancelled = await post(`/v1/card-checkouts/${attemptId}/cancel`, {});
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<CheckoutStatus>()).toMatchObject({
      phase: 'CANCELLED',
      state: 'CANCELLED',
    });
    // The balance is free again: a new checkout reserves the full amount.
    const next = await post('/v1/card-checkouts', {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 1,
    });
    expect(next.statusCode).toBe(201);
    expect(next.json<CheckoutStatus>().baseCents).toBe(1599);
    await post(`/v1/card-checkouts/${next.json<CheckoutStatus>().attemptId}/cancel`, {});
  });

  it('refuses staff without card collection, stale revisions and unknown checkouts', async () => {
    const orderId = await order(999);
    const forbidden = await post(
      '/v1/card-checkouts',
      { attemptId: systemIdGen.next(), orderId, expectedRevision: 1 },
      cook,
    );
    expect(forbidden.statusCode).toBe(403);
    const stale = await post('/v1/card-checkouts', {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 7,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('CARD_CONFLICT');
    // The terminal never chooses the amount or a tip.
    const extra = await post('/v1/card-checkouts', {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 1,
      baseCents: 1,
    });
    expect(extra.statusCode).toBe(400);
    expect((await get(`/v1/card-checkouts/${systemIdGen.next()}`)).statusCode).toBe(404);
    // No retry without a decline.
    const attemptId = systemIdGen.next();
    await post('/v1/card-checkouts', { attemptId, orderId, expectedRevision: 1 });
    const early = await post(`/v1/card-checkouts/${attemptId}/retry`, { generation: 1 });
    expect(early.json<{ retried: boolean }>().retried).toBe(false);
    await post(`/v1/card-checkouts/${attemptId}/cancel`, {});
  });

  it('answers a repeated attempt id as the same payment, whatever key, case or key length', async () => {
    const orderId = await order(1250);
    const attemptId = systemIdGen.next();
    // A long Idempotency-Key (the plugin allows 128 characters) still reserves.
    const first = await post(
      '/v1/card-checkouts',
      { attemptId, orderId, expectedRevision: 1 },
      undefined,
      'k'.repeat(120),
    );
    expect(first.statusCode).toBe(201);
    // Lost reply retried with a NEW key, or a double tap: the same attempt, never "nothing due".
    const again = await post('/v1/card-checkouts', {
      attemptId: attemptId.toUpperCase(),
      orderId,
      expectedRevision: 1,
    });
    expect(again.statusCode).toBe(201);
    expect(again.json<CheckoutStatus>()).toMatchObject({ attemptId, baseCents: 1250 });
    const rows = await db
      .selectFrom('payment_attempts')
      .select('id')
      .where('order_id', '=', orderId)
      .execute();
    expect(rows).toHaveLength(1);
    // The same attempt id for a different order is refused, not silently reused.
    const other = await order(700);
    const reused = await post('/v1/card-checkouts', {
      attemptId,
      orderId: other,
      expectedRevision: 1,
    });
    expect(reused.statusCode).toBe(422);
    // Staff actions accept the id in any case.
    const status = await get(`/v1/card-checkouts/${attemptId.toUpperCase()}`);
    expect(status.json<CheckoutStatus>().attemptId).toBe(attemptId);
    const cancelled = await post(`/v1/card-checkouts/${attemptId.toUpperCase()}/cancel`, {});
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<CheckoutStatus>().phase).toBe('CANCELLED');
  });

  it('lists open card payments for managers only, read-only (M6-T10a)', async () => {
    const orderId = await order(1250);
    const attemptId = systemIdGen.next();
    expect(
      (await post('/v1/card-checkouts', { attemptId, orderId, expectedRevision: 1 })).statusCode,
    ).toBe(201);
    const denied = await get('/v1/card-attention');
    expect(denied.statusCode).toBe(403);
    const listed = await get('/v1/card-attention', staff.manager.headers);
    expect(listed.statusCode).toBe(200);
    const attention = CardAttentionSchema.parse(listed.json());
    expect(attention.truncated).toBe(false);
    expect(attention.unreadable).toBe(0);
    const mine = attention.items.find((i) => i.status.attemptId === attemptId);
    expect(mine).toMatchObject({
      reason: 'OPEN',
      displayNumber: null,
      openedAt: clock.now().toISOString(),
      status: { orderId, state: 'RESERVED', baseCents: 1250 },
    });
    // Reading the list changes nothing; cancelling the payment clears it from the list.
    expect((await get(`/v1/card-checkouts/${attemptId}`)).json<CheckoutStatus>().state).toBe(
      'RESERVED',
    );
    await post(`/v1/card-checkouts/${attemptId}/cancel`, {});
    const after = CardAttentionSchema.parse(
      (await get('/v1/card-attention', staff.manager.headers)).json(),
    );
    expect(after.items.find((i) => i.status.attemptId === attemptId)).toBeUndefined();
  });

  it('managers check a payment with Stripe and release a reader; cashiers cannot (M6-T10b)', async () => {
    const orderId = await order(1875);
    const attemptId = systemIdGen.next();
    expect(
      (await post('/v1/card-checkouts', { attemptId, orderId, expectedRevision: 1 })).statusCode,
    ).toBe(201);
    for (const path of ['reconcile', 'release-reader']) {
      const refused = await post(`/v1/card-checkouts/${attemptId}/${path}`, {});
      expect(refused.statusCode, path).toBe(403);
      const missing = await post(
        `/v1/card-checkouts/${systemIdGen.next()}/${path}`,
        {},
        staff.manager.headers,
      );
      expect(missing.statusCode, path).toBe(404);
    }
    // Waiting for the card: Stripe says pending, nothing changes, the reader stays held.
    const waiting = await post(
      `/v1/card-checkouts/${attemptId}/reconcile`,
      {},
      staff.manager.headers,
    );
    expect(waiting.statusCode).toBe(200);
    expect(CardCheckResultSchema.parse(waiting.json())).toMatchObject({
      provider: 'PENDING',
      status: { phase: 'WAITING', state: 'RESERVED' },
    });
    const held = await post(
      `/v1/card-checkouts/${attemptId}/release-reader`,
      {},
      staff.manager.headers,
    );
    expect(ReaderReleaseResultSchema.parse(held.json())).toMatchObject({
      released: false,
      reason: 'PAYMENT_OPEN',
      status: { readerHeld: true },
    });
    // The customer taps; the manager's check books it without waiting for the next pass.
    sim.tap('approve');
    const paid = await post(`/v1/card-checkouts/${attemptId}/reconcile`, {}, staff.manager.headers);
    expect(CardCheckResultSchema.parse(paid.json())).toMatchObject({
      provider: 'CAPTURED',
      status: { phase: 'CAPTURED', state: 'CAPTURED', readerHeld: false },
    });
    // Each check is on record: who asked, what Stripe said, what the hub did with it.
    const checks = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'details', 'request_id'])
      .where('target_id', '=', attemptId)
      .where('action', '=', 'CARD_PAYMENT_CHECKED')
      .orderBy('occurred_at')
      .execute();
    expect(checks.map((c) => c.details)).toEqual([
      { provider: 'PENDING', before: 'RESERVED', result: 'WAITING' },
      { provider: 'CAPTURED', before: 'RESERVED', result: 'CAPTURED' },
    ]);
    expect(checks.every((c) => c.actor_employee_id === staff.manager.employeeId)).toBe(true);
    expect(checks.every((c) => typeof c.request_id === 'string' && c.request_id !== '')).toBe(true);
    const row = await db
      .selectFrom('orders')
      .select('payment_status')
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow();
    expect(row.payment_status).toBe('PAID');
    const free = await post(
      `/v1/card-checkouts/${attemptId}/release-reader`,
      {},
      staff.manager.headers,
    );
    expect(ReaderReleaseResultSchema.parse(free.json())).toMatchObject({
      released: true,
      reason: 'NOT_HELD',
    });
  });

  it('a manager frees a reader whose cancel never got an answer: stopped, told when, released, on record (M6-T10b)', async () => {
    const orderId = await order(990);
    const attemptId = systemIdGen.next();
    await post('/v1/card-checkouts', { attemptId, orderId, expectedRevision: 1 });
    // The cashier cancels, but the reader does not answer its own cancel.
    sim.knobs.failReaderCancel = true;
    try {
      const cancelled = await post(`/v1/card-checkouts/${attemptId}/cancel`, {});
      // The payment itself is settled at once: nothing charged, no exception, cash is fine.
      expect(cancelled.json<CheckoutStatus>()).toMatchObject({
        state: 'CANCELLED',
        phase: 'CANCELLED',
        readerHeld: true,
        exception: null,
      });
      // A second card payment waits for the reader and says so.
      const waitingOrder = await order(410);
      const waitingId = systemIdGen.next();
      const queued = await post('/v1/card-checkouts', {
        attemptId: waitingId,
        orderId: waitingOrder,
        expectedRevision: 1,
      });
      expect(queued.json<CheckoutStatus>()).toMatchObject({
        phase: 'READER_BUSY',
        readerHeld: false,
        canCancel: true,
      });
      const url = `/v1/card-checkouts/${attemptId}/release-reader`;
      // The reader still shows the dead prompt: nothing is released or stopped.
      const showing = ReaderReleaseResultSchema.parse(
        (await post(url, {}, staff.manager.headers)).json(),
      );
      expect(showing).toMatchObject({ released: false, reason: 'READER_NOT_IDLE', retryAt: null });
      // The prompt is gone. The first press stops the cancel and says when to come back.
      sim.clear();
      const key = systemIdGen.next();
      const first = ReaderReleaseResultSchema.parse(
        (await post(url, {}, staff.manager.headers, key)).json(),
      );
      expect(first).toMatchObject({
        released: false,
        reason: 'CANCEL_IN_FLIGHT',
        status: { readerHeld: true, exception: null },
      });
      const retryAt = Date.parse(first.retryAt ?? '');
      expect(retryAt).toBeGreaterThan(clock.now().getTime() + 10 * 60_000 - 1);
      expect(retryAt).toBeLessThanOrEqual(clock.now().getTime() + 11 * 60_000);
      clock.advance(retryAt - clock.now().getTime());
      staff = await refreshLogins(app, staff);
      const done = ReaderReleaseResultSchema.parse(
        (await post(url, {}, staff.manager.headers)).json(),
      );
      expect(done).toMatchObject({
        released: true,
        reason: 'RELEASED',
        retryAt: null,
        status: { readerHeld: false, state: 'CANCELLED' },
      });
      const audit = await db
        .selectFrom('audit_logs')
        .select(['action', 'actor_employee_id', 'request_id'])
        .where('target_id', '=', attemptId)
        .orderBy('occurred_at')
        .execute();
      expect(audit.map((a) => a.action)).toEqual([
        'CARD_READER_CANCEL_STOPPED',
        'CARD_READER_RELEASED',
      ]);
      expect(audit.every((a) => a.actor_employee_id === staff.manager.employeeId)).toBe(true);
      expect(audit.every((a) => typeof a.request_id === 'string' && a.request_id !== '')).toBe(
        true,
      );
      // The waiting payment gets the reader on the next pass.
      expect(await advance(waitingId)).toMatchObject({ state: 'WAITING' });
      sim.knobs.failReaderCancel = false;
      const tidy = await post(`/v1/card-checkouts/${waitingId}/cancel`, {});
      expect(tidy.json<CheckoutStatus>()).toMatchObject({ state: 'CANCELLED', readerHeld: false });
    } finally {
      sim.knobs.failReaderCancel = false;
    }
  });

  it('answers 503 when card payments are off', async () => {
    const off = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'card_routes' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await off.ready();
    try {
      const res = await off.inject({
        method: 'GET',
        url: `/v1/card-checkouts/${systemIdGen.next()}`,
        headers: staff.cashier.headers,
      });
      expect(res.statusCode).toBe(503);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CARD_PAYMENTS_OFF');
      const reader = await off.inject({
        method: 'GET',
        url: '/v1/card-reader',
        headers: staff.cashier.headers,
      });
      expect(reader.statusCode).toBe(503);
      const health = await off.inject({ method: 'GET', url: '/v1/health' });
      expect(health.json<{ cardPayments: boolean }>().cardPayments).toBe(false);
    } finally {
      await off.close();
    }
  });
});
