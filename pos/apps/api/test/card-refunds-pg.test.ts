import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  CardRefundStatusSchema,
  OrderCardRefundsSchema,
  type CardRefundStatus,
  type CheckoutStatus,
  type OrderSnapshot,
  type PaymentOperationResult,
  type RefundResult,
} from '@cassidys/contracts';
import { createDb, MenuStore, OrderStore, resetAndMigrate, type Db } from '@cassidys/database';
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
import { PINS, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M6-T09 over HTTP: a cashier asks for a card refund, a manager approves exactly that refund
 * with a PIN, the hub refunds through (fake) Stripe and books it once. The terminal sends
 * only the payment, the amount and why. Stripe is a stateful fake with idempotent keys.
 */
const base = testDatabaseBaseUrl();
const SANDBOX = {
  NODE_ENV: 'test',
  LOCATION_ID: 'card_refunds',
  CARD_PAYMENTS: 'sandbox',
  STRIPE_RESTRICTED_KEY: 'rk_test_SyntheticCardRefunds', // secret-scan: allow
  STRIPE_ACCOUNT_ID: 'acct_SyntheticCardRefunds',
  STRIPE_TERMINAL_LOCATION_ID: 'tml_SyntheticCardRefunds',
  STRIPE_READER_ID: 'tmr_SyntheticCardRefunds',
};

/** The shop's reader (the customer taps at once) and Stripe's refunds. */
function stripe() {
  let n = 0;
  const intents = new Map<string, { captured: boolean; cents: number }>();
  const replies = new Map<string, PaymentOperationResult | RefundResult>();
  const refunds = new Map<string, Extract<RefundResult, { kind: 'REFUND' }>>();
  const byRefund = new Map<string, string>();
  const state = { loseNext: false, refundCalls: 0 };
  const intentOf = (ref: string): PaymentOperationResult => {
    const i = intents.get(ref);
    if (!i) throw new Error('unknown intent');
    return {
      kind: 'INTENT',
      reference: ref,
      state: i.captured ? 'CAPTURED' : 'PENDING',
      receivedCents: i.captured ? i.cents : 0,
    };
  };
  const transport: PaymentOperationTransport = {
    execute(command) {
      const saved = replies.get(command.key);
      if (saved) return Promise.resolve(saved as PaymentOperationResult);
      let result: PaymentOperationResult;
      if (command.kind === 'CREATE') {
        n += 1;
        const ref = `pi_refunds${String(n)}`;
        intents.set(ref, { captured: false, cents: command.intent.baseCents });
        result = intentOf(ref);
      } else if (command.kind === 'PROCESS' && command.reference !== null) {
        const i = intents.get(command.reference);
        if (i) i.captured = true; // tapped and approved at once
        result = { kind: 'READER', reference: command.reference, action: 'IDLE', failure: null };
      } else throw new Error(`unexpected ${command.kind}`);
      replies.set(command.key, result);
      return Promise.resolve(result);
    },
    observeIntent: (command) => Promise.resolve(intentOf(command.reference ?? '')),
    observeReader: (command) =>
      Promise.resolve({
        kind: 'READER',
        reference: command.reference ?? '',
        action: 'IDLE',
        failure: null,
      }),
    readerHealth: () => Promise.resolve({ status: 'ONLINE', busy: false }),
    refund(command) {
      state.refundCalls += 1;
      const saved = replies.get(command.key);
      if (saved) return Promise.resolve(saved as RefundResult);
      const made = {
        kind: 'REFUND' as const,
        reference: `re_${command.refundId.replaceAll('-', '')}`,
        paymentRef: command.paymentRef,
        amountCents: command.amountCents,
        state: 'SUCCEEDED' as const,
      };
      refunds.set(made.reference, made);
      byRefund.set(command.refundId, made.reference);
      replies.set(command.key, made);
      if (state.loseNext) {
        state.loseNext = false;
        return Promise.reject(Object.assign(new Error('lost'), { code: 'OUTCOME_UNKNOWN' }));
      }
      return Promise.resolve(made);
    },
    observeRefund(command, reference) {
      const ref = reference ?? byRefund.get(command.refundId);
      const found = ref === undefined ? undefined : refunds.get(ref);
      return Promise.resolve(found ?? { kind: 'ABSENT', paymentRef: command.paymentRef });
    },
  };
  return { transport, state };
}

describe.skipIf(!base)('card refunds over HTTP (M6-T09)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  const sim = stripe();
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_card_refunds'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'card_refunds',
        name: 'Card refunds',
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
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const post = (url: string, body: object, headers: Record<string, string>, key?: string) =>
    app.inject({
      method: 'POST',
      url,
      payload: body,
      headers: { ...headers, 'idempotency-key': key ?? systemIdGen.next() },
    });
  const get = (url: string, headers = staff.cashier.headers) =>
    app.inject({ method: 'GET', url, headers });

  /** A sent pickup order, paid by card at the counter through the hub's checkout. */
  async function paidOrder(totalCents: number) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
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
    const attemptId = systemIdGen.next();
    const started = await post(
      '/v1/card-checkouts',
      { attemptId, orderId: id, expectedRevision: 1 },
      staff.cashier.headers,
    );
    expect(started.statusCode).toBe(201);
    const cards = app.cards;
    if (!cards) throw new Error('cards off');
    await cards.gateway.advance(app.locationId, attemptId);
    const status = (await get(`/v1/card-checkouts/${attemptId}`)).json<CheckoutStatus>();
    expect(status.phase).toBe('CAPTURED');
    const refundable = OrderCardRefundsSchema.parse(
      (await get(`/v1/orders/${id}/card-refunds`)).json(),
    );
    const payment = refundable.payments[0];
    if (!payment) throw new Error('no payment');
    return { orderId: id, paymentId: payment.paymentId };
  }
  const paymentStatus = async (orderId: string) =>
    (
      await db
        .selectFrom('orders')
        .select('payment_status')
        .where('id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).payment_status;

  it('a cashier asks, a manager approves exactly that refund, the hub books it once', async () => {
    const f = await paidOrder(2189);
    const body = {
      refundId: systemIdGen.next(),
      paymentId: f.paymentId,
      amountCents: 500,
      reason: 'CUSTOMER_COMPLAINT',
    };
    const asked = await post('/v1/card-refunds', body, staff.cashier.headers);
    expect(asked.statusCode).toBe(403);
    const refusal = asked.json<{
      error: {
        code: string;
        details: { permission: string; overridable: boolean; challenge: string };
      };
    }>().error;
    expect(refusal).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'REFUND', overridable: true },
    });
    expect(sim.state.refundCalls).toBe(0);
    // An approval for another amount is not this refund's.
    const other = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: {
        pin: PINS.manager,
        permission: 'REFUND',
        reason: 'Cold pizza',
        challenge: createHash('sha256').update('a different refund').digest('hex'),
      },
    });
    expect(other.statusCode).toBe(201);
    const wrong = await post(
      '/v1/card-refunds',
      { ...body, overrideId: other.json<{ overrideId: string }>().overrideId },
      staff.cashier.headers,
    );
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json<{ error: { code: string } }>().error.code).toBe('REFUND_APPROVAL_SPENT');

    const approval = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: {
        pin: PINS.manager,
        permission: 'REFUND',
        reason: 'Cold pizza',
        challenge: refusal.details.challenge,
      },
    });
    expect(approval.statusCode).toBe(201);
    const overrideId = approval.json<{ overrideId: string }>().overrideId;
    const key = systemIdGen.next();
    const done = await post(
      '/v1/card-refunds',
      { ...body, overrideId },
      staff.cashier.headers,
      key,
    );
    expect(done.statusCode).toBe(201);
    expect(CardRefundStatusSchema.parse(done.json())).toMatchObject({
      refundId: body.refundId,
      state: 'SUCCEEDED',
      amountCents: 500,
      requestedBy: { employeeId: staff.cashier.employeeId, name: 'Cashier' },
      approvedBy: { employeeId: staff.manager.employeeId, name: 'Manager' },
    });
    // A lost reply retried: the same answer, no second refund.
    const replay = await post(
      '/v1/card-refunds',
      { ...body, overrideId },
      staff.cashier.headers,
      key,
    );
    expect(replay.json<CardRefundStatus>().refundId).toBe(body.refundId);
    expect(sim.state.refundCalls).toBe(1);
    expect(await paymentStatus(f.orderId)).toBe('PARTIALLY_REFUNDED');
    expect(
      OrderCardRefundsSchema.parse((await get(`/v1/orders/${f.orderId}/card-refunds`)).json()),
    ).toMatchObject({
      payments: [
        { amountCents: 2189, refundedCents: 500, refundableCents: 1689, refundable: true },
      ],
      refunds: [{ refundId: body.refundId, state: 'SUCCEEDED' }],
    });
  });
  it('preserves a closed-day rollback as a nonretryable conflict', async () => {
    if (!app.cards) throw new Error('Missing fake gateway');
    const spy = vi
      .spyOn(app.cards.refunds, 'request')
      .mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'PBD01' }));
    try {
      const response = await post(
        '/v1/card-refunds',
        {
          refundId: systemIdGen.next(),
          paymentId: systemIdGen.next(),
          amountCents: 100,
          reason: 'CUSTOMER_COMPLAINT',
        },
        staff.manager.headers,
      );
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'BUSINESS_DAY_CLOSED', retryable: false },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('a manager refunds the rest directly; then nothing is left', async () => {
    const f = await paidOrder(1599);
    const full = await post(
      '/v1/card-refunds',
      {
        refundId: systemIdGen.next(),
        paymentId: f.paymentId,
        amountCents: 1599,
        reason: 'ORDER_CANCELLED',
      },
      staff.manager.headers,
    );
    expect(full.statusCode).toBe(201);
    expect(full.json<CardRefundStatus>()).toMatchObject({
      state: 'SUCCEEDED',
      approvedBy: { employeeId: staff.manager.employeeId },
    });
    expect(await paymentStatus(f.orderId)).toBe('REFUNDED');
    const more = await post(
      '/v1/card-refunds',
      {
        refundId: systemIdGen.next(),
        paymentId: f.paymentId,
        amountCents: 1,
        reason: 'OTHER',
        note: 'x',
      },
      staff.manager.headers,
    );
    expect(more.statusCode).toBe(409);
    expect(more.json<{ error: { code: string } }>().error.code).toBe('REFUND_ORDER_UNAVAILABLE');
  });

  it('refuses bad requests before Stripe: no note for OTHER, no amount, too much', async () => {
    const f = await paidOrder(1000);
    const calls = sim.state.refundCalls;
    for (const bad of [
      { amountCents: 100, reason: 'OTHER' },
      { amountCents: 0, reason: 'WRONG_ORDER' },
      { amountCents: 10.5, reason: 'WRONG_ORDER' },
      { amountCents: 100, reason: 'BECAUSE' },
    ]) {
      const res = await post(
        '/v1/card-refunds',
        { refundId: systemIdGen.next(), paymentId: f.paymentId, ...bad },
        staff.manager.headers,
      );
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const tooMuch = await post(
      '/v1/card-refunds',
      {
        refundId: systemIdGen.next(),
        paymentId: f.paymentId,
        amountCents: 1001,
        reason: 'WRONG_ORDER',
      },
      staff.manager.headers,
    );
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.json<{ error: { code: string } }>().error.code).toBe(
      'REFUND_AMOUNT_EXCEEDS_REFUNDABLE',
    );
    expect(sim.state.refundCalls).toBe(calls);
  });

  it('finishes a refund whose reply was lost, in the background; managers see it meanwhile', async () => {
    const f = await paidOrder(2400);
    sim.state.loseNext = true;
    const refundId = systemIdGen.next();
    const asked = await post(
      '/v1/card-refunds',
      { refundId, paymentId: f.paymentId, amountCents: 2400, reason: 'WRONG_ORDER' },
      staff.manager.headers,
    );
    expect(asked.json<CardRefundStatus>()).toMatchObject({ state: 'REQUESTED' });
    expect((await get('/v1/card-refund-attention')).statusCode).toBe(403);
    const list = await get('/v1/card-refund-attention', staff.manager.headers);
    expect(list.json<{ refunds: CardRefundStatus[] }>().refunds).toMatchObject([
      { refundId, state: 'REQUESTED' },
    ]);
    clock.advanceSeconds(61);
    const cards = app.cards;
    if (!cards) throw new Error('cards off');
    expect(await cards.refunds.pending(app.locationId, 10)).toEqual([refundId]);
    // M6-T10b: a manager takes the refund's next step now (the same saved key: Stripe
    // answers with the refund it already made). Cashiers cannot; unknown refunds are 404.
    expect(
      (await post(`/v1/card-refunds/${refundId}/reconcile`, {}, staff.cashier.headers)).statusCode,
    ).toBe(403);
    expect(
      (await post(`/v1/card-refunds/${systemIdGen.next()}/reconcile`, {}, staff.manager.headers))
        .statusCode,
    ).toBe(404);
    const checked = await post(`/v1/card-refunds/${refundId}/reconcile`, {}, staff.manager.headers);
    expect(checked.statusCode).toBe(200);
    expect(checked.json<CardRefundStatus>()).toMatchObject({ refundId, state: 'SUCCEEDED' });
    expect(sim.state.refundCalls).toBeGreaterThanOrEqual(2);
    expect(await cards.refunds.advance(app.locationId, refundId)).toMatchObject({
      state: 'SETTLED',
    });
    expect((await get(`/v1/card-refunds/${refundId}`)).json<CardRefundStatus>()).toMatchObject({
      state: 'SUCCEEDED',
    });
    expect(await paymentStatus(f.orderId)).toBe('REFUNDED');
    expect((await get(`/v1/card-refunds/${systemIdGen.next()}`)).statusCode).toBe(404);
  });
});

describe.skipIf(!base)('card refunds with card payments off', () => {
  it('answers that card payments are not set up', async () => {
    const db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_card_refunds_off'),
    });
    await resetAndMigrate(db);
    const location = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'refunds_off',
        name: 'Off',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'refunds_off' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    const staff = await seedStaff(db, app, location);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/card-refunds',
      headers: { ...staff.manager.headers, 'idempotency-key': systemIdGen.next() },
      payload: {
        refundId: systemIdGen.next(),
        paymentId: systemIdGen.next(),
        amountCents: 100,
        reason: 'WRONG_ORDER',
      },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('CARD_PAYMENTS_OFF');
    await app.close();
    await db.destroy();
  });
});
