import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type {
  OrderSnapshot,
  PaymentOperationResult,
  RefundCommand,
  RefundResult,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
  type FakeClock,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { PaymentCheckoutGateway } from '../src/accounting/checkout-gateway';
import { CardRefundGateway } from '../src/accounting/card-refund-gateway';
import { CardRefundStore } from '../src/accounting/card-refunds';
import { JournalExportStore } from '../src/reports/journal';
import { DailyCloseStore } from '../src/reports/daily-close';

/**
 * M6-T09: card refunds on the hub. A refund is held against its captured payment under that
 * payment's lock, sent to (fake) Stripe under one saved key, and its money (journal, order
 * event and revision) written exactly once from a saved Stripe success. The fake behaves
 * like Stripe's idempotent API: a repeated key replays the first reply.
 */
const base = testDatabaseBaseUrl();

/** Captures a card payment: create, present, the customer taps, captured. */
function reader(reference: string, capturedCents: number): PaymentOperationTransport {
  const replies = new Map<string, PaymentOperationResult>();
  let intent: 'PENDING' | 'CAPTURED' = 'PENDING';
  let action: 'IDLE' | 'WAITING' = 'IDLE';
  const intentResult = (): PaymentOperationResult => ({
    kind: 'INTENT',
    reference,
    state: intent,
    receivedCents: intent === 'CAPTURED' ? capturedCents : 0,
  });
  return {
    execute(command) {
      const saved = replies.get(command.key);
      if (saved) return Promise.resolve(saved);
      let result: PaymentOperationResult;
      if (command.kind === 'CREATE') result = intentResult();
      else if (command.kind === 'PROCESS') {
        action = 'WAITING';
        result = { kind: 'READER', reference, action, failure: null };
        // The customer taps at once.
        action = 'IDLE';
        intent = 'CAPTURED';
      } else throw new Error(`Unexpected ${command.kind}`);
      replies.set(command.key, result);
      return Promise.resolve(result);
    },
    observeIntent: () => Promise.resolve(intentResult()),
    observeReader: () =>
      Promise.resolve({ kind: 'READER', reference, action, failure: null } as const),
  };
}

/** Stripe's refunds, as far as the hub can see them. */
function stripeRefunds() {
  const firstReply = new Map<string, RefundResult>();
  const current = new Map<string, Extract<RefundResult, { kind: 'REFUND' }>>();
  const byRefund = new Map<string, string>();
  const made: string[] = [];
  const state = {
    mode: 'succeed' as 'succeed' | 'pending' | 'refuse' | 'down' | 'lose',
    creates: [] as string[],
    calls: 0,
  };
  const refund = (command: RefundCommand): Promise<RefundResult> => {
    state.calls += 1;
    if (state.mode === 'down') return Promise.reject(new Error('OUTCOME_UNKNOWN'));
    const replay = firstReply.get(command.key);
    if (replay) return Promise.resolve(replay);
    let result: RefundResult;
    if (state.mode === 'refuse')
      result = { kind: 'REFUSED', paymentRef: command.paymentRef, code: 'ALREADY_REFUNDED' };
    else {
      const created = {
        kind: 'REFUND' as const,
        // Stripe refund ids are unique everywhere (the hub refuses one reused).
        reference: `re_${systemIdGen.next().replaceAll('-', '')}`,
        paymentRef: command.paymentRef,
        amountCents: command.amountCents,
        state: state.mode === 'pending' ? ('PENDING' as const) : ('SUCCEEDED' as const),
      };
      state.creates.push(command.key);
      current.set(created.reference, created);
      byRefund.set(command.refundId, created.reference);
      made.push(created.reference);
      result = created;
    }
    firstReply.set(command.key, result);
    if (state.mode === 'lose') return Promise.reject(new Error('OUTCOME_UNKNOWN'));
    return Promise.resolve(result);
  };
  return {
    state,
    /** Stripe finishes its latest refund. */
    settle(to: 'SUCCEEDED' | 'FAILED') {
      const reference = made.at(-1);
      const r = reference === undefined ? undefined : current.get(reference);
      if (reference !== undefined && r) current.set(reference, { ...r, state: to });
    },
    with(transport: PaymentOperationTransport): PaymentOperationTransport {
      return {
        ...transport,
        refund,
        observeRefund(command, reference) {
          const ref = reference ?? byRefund.get(command.refundId);
          const found = ref === undefined ? undefined : current.get(ref);
          return Promise.resolve(found ?? { kind: 'ABSENT', paymentRef: command.paymentRef });
        },
      };
    },
  };
}

describe.skipIf(!base)('card refunds on the hub (M6-T09)', () => {
  let db: Db, menuId: string, orders: OrderStore;
  const location = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const manager = systemIdGen.next();
  const clock = fakeClock('2026-11-10T18:00:00Z');

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_card_refunds');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    // Refunds are audited against real staff and a paired terminal.
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: 'x',
      })
      .execute();
    for (const [id, name, role] of [
      [actor.employeeId, 'Morgan', 'MANAGER'],
      [manager, 'Riley', 'MANAGER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: name,
          role_id: role,
          pin_hash: 'x',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** A READY pickup order paid by card through the hub's own checkout. */
  async function paid(totalCents = 4250, time: FakeClock = clock) {
    const orderId = systemIdGen.next();
    const now = time.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-10',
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
        // One priced line, so the day's journal can add the order up.
        lines: [
          {
            lineId: 'l1',
            itemId: 'x',
            itemName: 'Pizza',
            variantId: 'large',
            variantName: 'Large',
            sizeKey: 'large',
            quantity: 1,
            taxCategoryId: 'food',
            components: [],
            unitCents: totalCents,
            extendedCents: totalCents,
            discountCents: 0,
            taxableCents: totalCents,
            toppingCount: 0,
            kitchen: { name: '', modifiers: [] },
          },
        ],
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
    await orders.create({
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
      occurredAt: time.now(),
    });
    const binding = {
      provider: 'stripe',
      environment: 'TEST' as const,
      accountId: 'acct_synthetic',
      terminalLocationId: 'tml_synthetic',
      readerId: `tmr_${systemIdGen.next().replaceAll('-', '')}`,
    };
    const intent = {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 1,
      baseCents: totalCents,
      tipCents: 0,
      currency: 'usd' as const,
      captureMode: 'AUTOMATIC' as const,
      binding,
    };
    const card = reader(`pi_${intent.attemptId.replaceAll('-', '')}`, totalCents);
    const checkout = new PaymentCheckoutGateway(db, time, systemIdGen, () => ({
      adapterVersion: 'fixture-v1',
      transport: card,
    }));
    await checkout.start(location, intent, { actor, key: systemIdGen.next(), canCollect: true });
    expect(await checkout.advance(location, intent.attemptId)).toMatchObject({
      state: 'CAPTURED',
    });
    const payment = await db
      .selectFrom('payments')
      .selectAll()
      .where('order_id', '=', orderId)
      .executeTakeFirstOrThrow();
    return { orderId, paymentId: payment.id, card };
  }

  function refunds(
    stripe: ReturnType<typeof stripeRefunds>,
    card: PaymentOperationTransport,
    time: FakeClock = clock,
  ) {
    return new CardRefundGateway(db, time, systemIdGen, () => ({
      adapterVersion: 'refund-fixture-v1',
      transport: stripe.with(card),
    }));
  }
  const authority = (key: string = systemIdGen.next()) => ({ actor, key });
  const ask = (paymentId: string, amountCents: number, refundId: string = systemIdGen.next()) => ({
    refundId,
    paymentId,
    amountCents,
    reason: 'CUSTOMER_COMPLAINT' as const,
  });
  const order = (id: string) => orders.get(id);
  const journal = (refundId: string) =>
    db
      .selectFrom('journal_transactions as j')
      .innerJoin('journal_postings as p', 'p.transaction_id', 'j.id')
      .innerJoin('money_accounts as a', 'a.id', 'p.account_id')
      .select(['a.kind', 'p.delta_cents'])
      .where('j.source_type', '=', 'CARD_REFUNDED')
      .where('j.source_id', '=', refundId)
      .orderBy('p.position')
      .execute();

  it('refunds part, then the rest: money written once each, nothing beyond the capture', async () => {
    const f = await paid(4250);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    const first = await gateway.request(location, ask(f.paymentId, 1000), authority());
    expect(first).toMatchObject({ state: 'SUCCEEDED', amountCents: 1000, needsReview: false });
    expect(await journal(first.refundId)).toEqual([
      { kind: 'PROCESSOR_CLEARING', delta_cents: -1000 },
      { kind: 'ORDER_CLEARING', delta_cents: 1000 },
    ]);
    expect(await order(f.orderId)).toMatchObject({
      paymentStatus: 'PARTIALLY_REFUNDED',
      fulfillmentStatus: 'READY',
    });
    expect(await gateway.forOrder(location, f.orderId)).toMatchObject({
      payments: [{ amountCents: 4250, refundedCents: 1000, heldCents: 0, refundableCents: 3250 }],
    });
    const rest = await gateway.request(location, ask(f.paymentId, 3250), authority());
    expect(rest.state).toBe('SUCCEEDED');
    expect(await order(f.orderId)).toMatchObject({ paymentStatus: 'REFUNDED' });
    const events = await db
      .selectFrom('order_events')
      .select(['type', 'payload'])
      .where('order_id', '=', f.orderId)
      .where('type', '=', 'OrderCardRefunded')
      .orderBy('revision')
      .execute();
    expect(events.map((e) => e.payload)).toMatchObject([
      { amountCents: 1000, refundedCents: 1000, capturedCents: 4250 },
      { amountCents: 3250, refundedCents: 4250, capturedCents: 4250 },
    ]);
    // Nothing left: refused before Stripe is asked.
    await expect(gateway.request(location, ask(f.paymentId, 1), authority())).rejects.toThrow(
      'ORDER_UNAVAILABLE',
    );
    expect(stripe.state.creates).toEqual([`refund:${first.refundId}`, `refund:${rest.refundId}`]);
    // The card payment row and its capture journal are untouched.
    expect(
      await db
        .selectFrom('payments')
        .select('amount_cents')
        .where('id', '=', f.paymentId)
        .execute(),
    ).toEqual([{ amount_cents: 4250 }]);
  });

  it('answers a replayed request with the same refund, and refuses a changed one', async () => {
    const f = await paid(2000);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    const key = systemIdGen.next();
    const body = ask(f.paymentId, 500);
    const once = await gateway.request(location, body, authority(key));
    const again = await gateway.request(location, body, authority(key));
    expect(again).toMatchObject({ refundId: once.refundId, state: 'SUCCEEDED' });
    await expect(
      gateway.request(location, { ...body, amountCents: 600 }, authority(key)),
    ).rejects.toThrow('KEY_REUSED');
    // The same refund asked again under a new key (reply lost, Refund pressed again): the
    // same refund comes back; the same id with anything changed is refused.
    expect(await gateway.request(location, body, authority())).toMatchObject({
      refundId: once.refundId,
      state: 'SUCCEEDED',
    });
    await expect(
      gateway.request(location, { ...body, reason: 'WRONG_ORDER' }, authority()),
    ).rejects.toThrow('KEY_REUSED');
    expect(stripe.state.creates).toHaveLength(1);
  });

  it('daily close counts only successful refunds on their own day and keeps TEST money separate', async () => {
    const time = fakeClock('2026-11-09T20:00:00Z');
    const f = await paid(2500, time);
    const stripe = stripeRefunds();
    stripe.state.mode = 'pending';
    time.set('2026-11-10T20:00:00Z');
    const gateway = refunds(stripe, f.card, time);
    const close = new DailyCloseStore(db);
    const before = await close.preview(location, '2026-11-10', time.now());
    const refund = await gateway.request(location, ask(f.paymentId, 700), authority());
    expect((await close.preview(location, '2026-11-10', time.now())).totals.tenders).toEqual(
      before.totals.tenders,
    );
    stripe.settle('SUCCEEDED');
    await gateway.advance(location, refund.refundId);
    const after = await close.preview(location, '2026-11-10', time.now());
    expect(
      after.totals.tenders.testCard.refundedCents - before.totals.tenders.testCard.refundedCents,
    ).toBe(700);
    expect(after.totals.tenders.testCard.netCents - before.totals.tenders.testCard.netCents).toBe(
      -700,
    );
    expect(after.totals.tenders.testCard.receivedCents).toBe(
      before.totals.tenders.testCard.receivedCents,
    );
    expect(after.totals.tenders.shopNetCents).toBe(before.totals.tenders.shopNetCents);
    expect(after.totals.tenders.shopRefundedCents).toBe(before.totals.tenders.shopRefundedCents);
    const prior = await close.preview(location, '2026-11-09', time.now());
    expect(prior.totals.tenders.testCard).toMatchObject({
      receivedCents: 2500,
      refundedCents: 0,
      netCents: 2500,
    });
  });

  it('lets only one of two managers refund the same money at once', async () => {
    const f = await paid(4250);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    const store = new CardRefundStore(db, clock, systemIdGen);
    const results = await Promise.allSettled([
      store.request(location, ask(f.paymentId, 3000), authority(), () => 'refund-fixture-v1'),
      store.request(location, ask(f.paymentId, 3000), authority(), () => 'refund-fixture-v1'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(String(refused?.reason)).toMatch(/AMOUNT_EXCEEDS_REFUNDABLE/);
    // Held while Stripe has not answered: the rest is still free, no more.
    expect(await gateway.forOrder(location, f.orderId)).toMatchObject({
      payments: [{ heldCents: 3000, refundableCents: 1250 }],
    });
    // The database refuses it too, whatever the code above it does.
    const held = await db
      .selectFrom('card_refunds')
      .selectAll()
      .where('payment_id', '=', f.paymentId)
      .executeTakeFirstOrThrow();
    const id = systemIdGen.next();
    const over = {
      ...held,
      id,
      request_key: systemIdGen.next(),
      amount_cents: 1251,
      command: JSON.stringify({
        ...(held.command as object),
        refundId: id,
        key: `refund:${id}`,
        amountCents: 1251,
      }),
    };
    await expect(db.insertInto('card_refunds').values(over).execute()).rejects.toMatchObject({
      code: 'CR003',
    });
  });

  it('survives a lost reply: the amount stays held, the same key finds the same refund', async () => {
    const time = fakeClock('2026-11-10T19:00:00Z');
    const f = await paid(3000, time);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card, time);
    stripe.state.mode = 'lose';
    const asked = await gateway.request(location, ask(f.paymentId, 3000), authority());
    expect(asked).toMatchObject({ state: 'REQUESTED' });
    // Still held: no second refund of the same money while the first is unanswered.
    await expect(gateway.request(location, ask(f.paymentId, 3000), authority())).rejects.toThrow(
      'AMOUNT_EXCEEDS_REFUNDABLE',
    );
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'WAITING' });
    stripe.state.mode = 'succeed';
    time.advanceSeconds(61);
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'SETTLED' });
    expect(await gateway.status(location, asked.refundId)).toMatchObject({ state: 'SUCCEEDED' });
    expect(stripe.state.creates).toEqual([`refund:${asked.refundId}`]);
    expect(await order(f.orderId)).toMatchObject({ paymentStatus: 'REFUNDED' });
  });

  it('keeps a pending refund held until Stripe settles it; a failure frees the amount', async () => {
    const f = await paid(2500);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    stripe.state.mode = 'pending';
    const asked = await gateway.request(location, ask(f.paymentId, 2500), authority());
    expect(asked).toMatchObject({ state: 'PENDING' });
    expect(await order(f.orderId)).toMatchObject({ paymentStatus: 'PAID' });
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'PENDING' });
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'PENDING' });
    // Reads that say the same as the last receipt are not stored again.
    const receipts = () =>
      db
        .selectFrom('card_refund_observations')
        .select('source')
        .where('refund_id', '=', asked.refundId)
        .execute();
    expect(await receipts()).toEqual([{ source: 'SEND' }]);
    stripe.settle('FAILED');
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'SETTLED' });
    expect(await gateway.status(location, asked.refundId)).toMatchObject({
      state: 'FAILED',
      failure: 'PROVIDER_FAILED',
    });
    expect(await journal(asked.refundId)).toEqual([]);
    stripe.state.mode = 'pending';
    const second = await gateway.request(location, ask(f.paymentId, 2500), authority());
    stripe.settle('SUCCEEDED');
    await gateway.advance(location, second.refundId);
    expect(await gateway.status(location, second.refundId)).toMatchObject({ state: 'SUCCEEDED' });
    expect(await order(f.orderId)).toMatchObject({ paymentStatus: 'REFUNDED' });
  });

  it('records an outright refusal as failed, with nothing held', async () => {
    const f = await paid(1800);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    stripe.state.mode = 'refuse';
    const asked = await gateway.request(location, ask(f.paymentId, 1800), authority());
    expect(asked).toMatchObject({ state: 'FAILED', failure: 'REFUSED' });
    expect(await gateway.forOrder(location, f.orderId)).toMatchObject({
      payments: [{ refundedCents: 0, heldCents: 0, refundableCents: 1800 }],
    });
    expect(await order(f.orderId)).toMatchObject({ paymentStatus: 'PAID' });
  });

  it('after the retry window, searches Stripe before deciding it was never made', async () => {
    const time = fakeClock('2026-11-10T20:00:00Z');
    const f = await paid(1500, time);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card, time);
    stripe.state.mode = 'down';
    const asked = await gateway.request(location, ask(f.paymentId, 1500), authority());
    expect(asked.state).toBe('REQUESTED');
    // Recovery keeps retrying the same key; the last try lands just before the window ends.
    time.advance(23 * 60 * 60 * 1000 - 30_000);
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'UNKNOWN' });
    time.advanceSeconds(31);
    // Window closed: blocked, no more sends, and no search until the last lease is long gone.
    const calls = stripe.state.calls;
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'WAITING' });
    expect(stripe.state.calls).toBe(calls);
    expect(await gateway.status(location, asked.refundId)).toMatchObject({ needsReview: true });
    time.advanceMinutes(10);
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'SETTLED' });
    expect(await gateway.status(location, asked.refundId)).toMatchObject({
      state: 'FAILED',
      failure: 'NOT_CREATED',
    });
    expect(stripe.state.calls).toBe(calls);

    // Same story, but a lost reply did make it: the search finds it and books it.
    const g = await paid(1500, time);
    stripe.state.mode = 'lose';
    const made = await gateway.request(location, ask(g.paymentId, 1500), authority());
    stripe.state.mode = 'down';
    // The hub clock jumps a day ahead: the window closes at once, but the search still waits
    // ten minutes from then (a create sent seconds ago could still be landing).
    time.advance(24 * 60 * 60 * 1000);
    expect(await gateway.advance(location, made.refundId)).toMatchObject({ state: 'WAITING' });
    time.advanceMinutes(9);
    expect(await gateway.advance(location, made.refundId)).toMatchObject({ state: 'WAITING' });
    time.advanceMinutes(1);
    expect(await gateway.advance(location, made.refundId)).toMatchObject({ state: 'SETTLED' });
    expect(await gateway.status(location, made.refundId)).toMatchObject({
      state: 'SUCCEEDED',
      moneyReturned: true,
    });
  });

  it('expires a refund that was never sent, instead of sending it a day late', async () => {
    const time = fakeClock('2026-11-10T21:00:00Z');
    const f = await paid(1300, time);
    const stripe = stripeRefunds();
    const store = new CardRefundStore(db, time, systemIdGen);
    // Saved, then the hub stopped before anything went to Stripe.
    const asked = await store.request(
      location,
      ask(f.paymentId, 1300),
      authority(),
      () => 'refund-fixture-v1',
    );
    const gateway = refunds(stripe, f.card, time);
    time.advance(23 * 60 * 60 * 1000);
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'WAITING' });
    time.advanceMinutes(10);
    expect(await gateway.advance(location, asked.refundId)).toMatchObject({ state: 'SETTLED' });
    expect(stripe.state.calls).toBe(0);
    expect(await gateway.status(location, asked.refundId)).toMatchObject({
      state: 'FAILED',
      failure: 'NOT_CREATED',
      moneyReturned: false,
    });
    expect(await gateway.forOrder(location, f.orderId)).toMatchObject({
      payments: [{ heldCents: 0, refundableCents: 1300 }],
    });
    // The database refuses a first send that late as well.
    const late = await store.request(
      location,
      ask(f.paymentId, 1300),
      authority(),
      () => 'refund-fixture-v1',
    );
    time.advance(23 * 60 * 60 * 1000);
    await expect(
      db
        .insertInto('card_refund_sends')
        .values({
          id: systemIdGen.next(),
          refund_id: late.refundId,
          ordinal: 1,
          sent_at: time.now(),
          lease_until: new Date(time.now().getTime() + 60_000),
          retry_before: new Date(time.now().getTime() + 23 * 60 * 60 * 1000),
        })
        .execute(),
    ).rejects.toMatchObject({ code: 'CR006' });
  });

  it('spends a manager approval once, for this refund only', async () => {
    const f = await paid(2200);
    const stripe = stripeRefunds();
    const gateway = refunds(stripe, f.card);
    const session = systemIdGen.next();
    await db
      .insertInto('staff_sessions')
      .values({
        id: session,
        location_id: location,
        employee_id: actor.employeeId,
        device_id: actor.deviceId,
        token_hash: createHash('sha256').update(session).digest('hex'),
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    const challenge = createHash('sha256').update('this refund').digest('hex');
    const overrideId = systemIdGen.next();
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: location,
        approved_by_employee_id: manager,
        requested_by_session_id: session,
        device_id: actor.deviceId,
        permission: 'REFUND',
        reason: 'Burnt pizza',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 60_000),
        consumed_at: null,
        challenge,
      })
      .execute();
    const approval = { overrideId, sessionId: session, challenge };
    await expect(
      gateway.request(location, ask(f.paymentId, 500), {
        ...authority(),
        approval: { ...approval, challenge: 'another-change' },
      }),
    ).rejects.toThrow('APPROVAL_SPENT');
    const done = await gateway.request(location, ask(f.paymentId, 500), {
      ...authority(),
      approval,
    });
    expect(done).toMatchObject({ state: 'SUCCEEDED', approvedBy: { employeeId: manager } });
    await expect(
      gateway.request(location, ask(f.paymentId, 500), { ...authority(), approval }),
    ).rejects.toThrow('APPROVAL_SPENT');
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id'])
      .where('target_id', '=', done.refundId)
      .orderBy('action')
      .execute();
    expect(audit).toEqual([
      { action: 'CARD_REFUND_REQUESTED', actor_employee_id: actor.employeeId },
      { action: 'MANAGER_OVERRIDE_USED', actor_employee_id: manager },
    ]);
  });

  it('refuses what it cannot refund: another account, a cash payment, an unknown payment', async () => {
    const f = await paid(1200);
    const stripe = stripeRefunds();
    const elsewhere = new CardRefundGateway(db, clock, systemIdGen, () => null);
    await expect(elsewhere.request(location, ask(f.paymentId, 100), authority())).rejects.toThrow(
      'CONFIGURATION_REQUIRED',
    );
    expect(await elsewhere.forOrder(location, f.orderId)).toMatchObject({
      payments: [{ refundable: false, refundableCents: 0 }],
    });
    await expect(
      refunds(stripe, f.card).request(location, ask(systemIdGen.next(), 100), authority()),
    ).rejects.toThrow('NOT_FOUND');
    expect(stripe.state.calls).toBe(0);
  });

  it('refunds a cancelled order, and its day journal balances with a refund line', async () => {
    const time = fakeClock('2026-11-12T18:00:00Z');
    const f = await paid(1080, time);
    const before = await orders.get(f.orderId);
    if (!before) throw new Error('order');
    await orders.revise(f.orderId, before.revision, {
      snapshot: {
        ...before,
        revision: before.revision + 1,
        fulfillmentStatus: 'CANCELLED',
        updatedAt: time.now().toISOString(),
      },
      events: [{ type: 'OrderCancelled', reason: 'Customer left' }],
      actor,
      occurredAt: time.now(),
    });
    const stripe = stripeRefunds();
    const done = await refunds(stripe, f.card, time).request(
      location,
      { ...ask(f.paymentId, 1080), reason: 'ORDER_CANCELLED' },
      authority(),
    );
    expect(done.state).toBe('SUCCEEDED');
    expect(await order(f.orderId)).toMatchObject({
      paymentStatus: 'REFUNDED',
      fulfillmentStatus: 'CANCELLED',
    });
    const exported = await new JournalExportStore(db).export(
      location,
      { from: '2026-11-12', to: '2026-11-12' },
      new Date('2026-11-14T00:00:00Z'),
    );
    const lines = exported.days[0]?.entry.lines ?? [];
    const debits = lines.reduce((s, l) => s + l.debitCents, 0);
    expect(debits).toBe(lines.reduce((s, l) => s + l.creditCents, 0));
    // Paid, cancelled and refunded the same day: card in and out, no sale, no credit left.
    expect(lines.filter((l) => l.account === 'CUSTOMER_CREDITS')).toEqual([]);
    expect(lines.filter((l) => l.account === 'SALES')).toEqual([]);
  });

  it('keeps the history: no state without its receipt, no edits, no deletes', async () => {
    const f = await paid(900);
    const stripe = stripeRefunds();
    stripe.state.mode = 'down';
    const asked = await refunds(stripe, f.card).request(
      location,
      ask(f.paymentId, 900),
      authority(),
    );
    const update = (set: Record<string, unknown>) =>
      db.updateTable('card_refunds').set(set).where('id', '=', asked.refundId).execute();
    await expect(
      update({ state: 'FAILED', failure: 'REFUSED', resolved_at: clock.now() }),
    ).rejects.toMatchObject({ code: 'CR005' });
    await expect(update({ amount_cents: 1 })).rejects.toMatchObject({ code: 'CR004' });
    await expect(
      db.deleteFrom('card_refunds').where('id', '=', asked.refundId).execute(),
    ).rejects.toMatchObject({ code: 'CR004' });
    // A success needs its journal and order event in the same transaction.
    await db
      .insertInto('card_refund_observations')
      .values({
        id: systemIdGen.next(),
        refund_id: asked.refundId,
        source: 'POLL',
        send_id: null,
        result: JSON.stringify({
          kind: 'REFUND',
          reference: 're_forged',
          paymentRef: (
            await db
              .selectFrom('payments')
              .select('provider_ref')
              .where('id', '=', f.paymentId)
              .executeTakeFirstOrThrow()
          ).provider_ref,
          amountCents: 900,
          state: 'SUCCEEDED',
        }),
        recorded_at: clock.now(),
      })
      .execute();
    // A Stripe success the books do not show yet: flagged, and never "refund it again".
    expect(
      await new CardRefundStore(db, clock, systemIdGen).status(location, asked.refundId),
    ).toMatchObject({ state: 'REQUESTED', moneyReturned: true, needsReview: true });
    const someJournal = await db
      .selectFrom('journal_transactions')
      .select('id')
      .where('location_id', '=', location)
      .executeTakeFirstOrThrow();
    await expect(
      update({
        state: 'SUCCEEDED',
        provider_refund_id: 're_forged',
        journal_id: someJournal.id,
        order_revision: 3,
        resolved_at: clock.now(),
      }),
    ).rejects.toMatchObject({ code: 'CR008' });
  });
});
