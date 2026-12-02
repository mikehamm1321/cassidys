import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot, PaymentOperationResult } from '@cassidys/contracts';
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
import { CheckoutRecoveryStore } from '../src/accounting/checkout-recovery';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { PaymentOperationStore } from '../src/accounting/payment-operations';

/**
 * M6-T10b: a card payment must never stay stuck. Cancelling a payment that never reached
 * the reader finishes at once (no Stripe, no reader needed); conflicting receipts no longer
 * stop a cancel or a fresh look at Stripe; and a manager can release a reader the hub still
 * holds, but only on fresh proof that the payment is final and the reader idle.
 * One simulated Stripe account and one reader per test, shared by its payments.
 */
const base = testDatabaseBaseUrl();

type Kind = 'CREATE' | 'PROCESS' | 'CAPTURE' | 'CANCEL_READER' | 'CANCEL_INTENT';

function stripe() {
  const intents = new Map<string, { state: 'PENDING' | 'CAPTURED' | 'CANCELLED'; cents: number }>();
  const replies = new Map<string, PaymentOperationResult>();
  let current: string | null = null;
  let action: 'IDLE' | 'WAITING' = 'IDLE';
  let failure: 'DECLINED' | null = null;
  const state = {
    /** Nothing reaches Stripe. */
    down: false,
    /** These operations never get an answer (reads still work). */
    failing: new Set<Kind>(),
    /** The next operation of this kind is performed, but its answer is lost. */
    loseNext: null as Kind | null,
    /** Runs once, in the middle of the next call of this kind (something else happens meanwhile). */
    during: null as {
      at: Kind | 'READ_INTENT' | 'READ_READER';
      run: () => Promise<unknown>;
    } | null,
    calls: [] as string[],
  };
  const meanwhile = async (at: Kind | 'READ_INTENT' | 'READ_READER') => {
    if (state.during?.at !== at) return;
    const { run } = state.during;
    state.during = null;
    await run();
  };
  const unknown = () => Object.assign(new Error('OUTCOME_UNKNOWN'), { code: 'OUTCOME_UNKNOWN' });
  const intentOf = (ref: string): PaymentOperationResult => {
    const i = intents.get(ref);
    if (!i) throw unknown();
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
    async execute(command) {
      state.calls.push(`${command.kind}:${command.attemptId}`);
      if (state.down || state.failing.has(command.kind)) throw unknown();
      const ref = command.reference;
      // Like the real adapter: while the reader is busy with another payment it refuses
      // everything that involves the reader (cancelling or capturing an intent does not).
      if (
        action === 'WAITING' &&
        current !== ref &&
        !['CANCEL_INTENT', 'CAPTURE'].includes(command.kind)
      )
        throw unknown();
      // The request is on its way; other things can happen before Stripe acts on it.
      await meanwhile(command.kind);
      const saved = replies.get(command.key);
      if (saved) return saved;
      let result: PaymentOperationResult;
      if (command.kind === 'CREATE') {
        const created = `pi_${command.attemptId.replaceAll('-', '')}`;
        intents.set(created, {
          state: 'PENDING',
          cents: command.intent.baseCents + command.intent.tipCents,
        });
        result = intentOf(created);
      } else if (ref === null) throw unknown();
      else if (command.kind === 'PROCESS') {
        // Like the real adapter: only an open intent, never on top of a reader action.
        if (intents.get(ref)?.state !== 'PENDING' || action === 'WAITING') throw unknown();
        current = ref;
        action = 'WAITING';
        failure = null;
        result = readerOf(ref);
      } else if (command.kind === 'CANCEL_READER') {
        if (current === ref) action = 'IDLE';
        result = { kind: 'READER', reference: ref, action: 'IDLE', failure: null };
      } else if (command.kind === 'CANCEL_INTENT') {
        const i = intents.get(ref);
        if (!i || i.state === 'CAPTURED') throw unknown();
        i.state = 'CANCELLED';
        // The reader keeps showing the prompt of a cancelled intent until its own action is
        // cancelled or ends by itself (seen in the Stripe TEST sandbox, smoke scenario E).
        result = intentOf(ref);
      } else throw unknown();
      replies.set(command.key, result);
      if (state.loseNext === command.kind) {
        state.loseNext = null;
        throw unknown();
      }
      return result;
    },
    async observeIntent(command) {
      await meanwhile('READ_INTENT');
      if (state.down) throw unknown();
      return intentOf(command.reference ?? '');
    },
    async observeReader(command) {
      await meanwhile('READ_READER');
      if (state.down) throw unknown();
      // Busy with another payment: the real adapter refuses to speak for it.
      if (action === 'WAITING' && current !== command.reference) throw unknown();
      return readerOf(command.reference ?? '');
    },
  };
  return {
    transport,
    state,
    /** The prompt left the reader by itself (it timed out, or the reader restarted). */
    clear() {
      action = 'IDLE';
    },
    /** The customer taps the card that is waiting on the reader. */
    tap(outcome: 'approve' | 'decline') {
      if (current === null || action !== 'WAITING') throw new Error('nothing waiting');
      action = 'IDLE';
      if (outcome === 'decline') failure = 'DECLINED';
      else {
        const i = intents.get(current);
        if (i) i.state = 'CAPTURED';
      }
    },
    /** Something outside the hub changed the intent (the Stripe Dashboard, a late tap). */
    set(attemptId: string, to: 'CAPTURED' | 'CANCELLED') {
      const i = intents.get(`pi_${attemptId.replaceAll('-', '')}`);
      if (!i) throw new Error('no such intent');
      i.state = to;
      if (current === `pi_${attemptId.replaceAll('-', '')}`) action = 'IDLE';
    },
    exists: (attemptId: string) => intents.has(`pi_${attemptId.replaceAll('-', '')}`),
    callsFor: (attemptId: string) =>
      state.calls.filter((c) => c.endsWith(`:${attemptId}`)).map((c) => c.split(':')[0]),
  };
}

describe.skipIf(!base)('manager tools for a stuck card payment (M6-T10b)', () => {
  let db: Db, menuId: string, orders: OrderStore;
  const location = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-11T18:00:00Z');
  const context = () => ({ actor, key: systemIdGen.next(), canCollect: true });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_checkout_manager_tools');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    // A manager's release is audited against real staff and a paired terminal.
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
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: location,
        display_name: 'Morgan',
        role_id: 'MANAGER',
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

  /** A READY pickup order and a card intent for its whole balance on `readerId`. */
  async function fixture(readerId: string, time: FakeClock = clock, baseCents = 4250) {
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
        subtotalCents: baseCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: baseCents,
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
    const intent = {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 1,
      baseCents,
      tipCents: 0,
      currency: 'usd' as const,
      captureMode: 'AUTOMATIC' as const,
      binding: {
        provider: 'stripe',
        environment: 'TEST' as const,
        accountId: 'synthetic-account',
        terminalLocationId: 'synthetic-location',
        readerId,
      },
    };
    return { intent, id: intent.attemptId, orderId };
  }
  const reader = () => `reader-${systemIdGen.next()}`;
  const gatewayFor = (sim: ReturnType<typeof stripe>, time: FakeClock = clock) =>
    new PaymentCheckoutGateway(db, time, systemIdGen, () => ({
      adapterVersion: 'fixture-v1',
      transport: sim.transport,
    }));
  const attempt = (id: string) =>
    db
      .selectFrom('payment_attempts')
      .select(['state', 'provider_ref'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const claim = (id: string) =>
    db
      .selectFrom('checkout_reader_claims')
      .select('release_observation_id')
      .where('attempt_id', '=', id)
      .executeTakeFirst();
  const paymentStatus = async (orderId: string) => (await orders.get(orderId))?.paymentStatus;

  it('cancels at once a payment that never reached Stripe: nothing was presented, nothing is held', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const readerId = reader();
    const f = await fixture(readerId);
    sim.state.down = true;
    expect(await gateway.start(location, f.intent, context())).toMatchObject({ state: 'UNKNOWN' });
    // The internet is still down: the cashier cancels and can move on.
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({ state: 'CANCELLED' });
    expect(await attempt(f.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
    expect(await claim(f.id)).toBeUndefined();
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      phase: 'CANCELLED',
      readerHeld: false,
      exception: null,
    });
    expect(await gateway.pending(location, 1000)).not.toContain(f.id);
    // The order's balance is free again and the reader was never taken.
    sim.state.down = false;
    const again = { ...f.intent, attemptId: systemIdGen.next() };
    expect(await gateway.start(location, again, context())).toMatchObject({ state: 'WAITING' });
    sim.tap('approve');
    expect(await gateway.advance(location, again.attemptId)).toMatchObject({ state: 'CAPTURED' });
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    // The cancelled attempt stays cancelled and asks Stripe nothing more.
    const calls = sim.callsFor(f.id).length;
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'CANCELLED' });
    expect(sim.callsFor(f.id)).toHaveLength(calls);
  });

  it('cancels at once when the first answer was lost; the late answer changes nothing', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-11T19:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    // Stripe made the intent, but the hub never heard back.
    sim.state.loseNext = 'CREATE';
    expect(await gateway.start(location, f.intent, context())).toMatchObject({ state: 'UNKNOWN' });
    expect(sim.exists(f.id)).toBe(true);
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({ state: 'CANCELLED' });
    expect(await attempt(f.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
    // Never presented, so no card can have paid. Later passes (and the saved key, which
    // would now be answered) send nothing and bind nothing.
    time.advanceSeconds(61);
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'CANCELLED' });
    expect(await gateway.reconcile(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      provider: null,
    });
    expect(sim.callsFor(f.id)).toEqual(['CREATE']);
    expect(await attempt(f.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
  });

  it('cancels a payment waiting behind another one without touching the reader', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const readerId = reader();
    const first = await fixture(readerId);
    const second = await fixture(readerId);
    expect(await gateway.start(location, first.intent, context())).toMatchObject({
      state: 'WAITING',
    });
    // The first payment holds the reader: the second one waits, says so, and asks Stripe
    // for nothing yet (a request Stripe would refuse while the reader is busy).
    expect(await gateway.start(location, second.intent, context())).toMatchObject({
      state: 'READER_BUSY',
    });
    expect(await gateway.advance(location, second.id)).toMatchObject({ state: 'READER_BUSY' });
    expect(sim.callsFor(second.id)).toEqual([]);
    expect(await claim(second.id)).toBeUndefined();
    expect(await gateway.status(location, second.id)).toMatchObject({
      state: 'RESERVED',
      phase: 'READER_BUSY',
      readerHeld: false,
      canCancel: true,
    });
    expect(await gateway.status(location, first.id)).toMatchObject({ phase: 'WAITING' });
    // The second cashier gives up: cancelled at once, the first customer's tap untouched.
    expect(await gateway.cancel(location, second.id, context())).toMatchObject({
      state: 'CANCELLED',
    });
    expect(sim.callsFor(second.id)).toEqual([]);
    expect(await attempt(second.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
    sim.tap('approve');
    expect(await gateway.advance(location, first.id)).toMatchObject({
      state: 'CAPTURED',
      readerReleased: true,
    });
    expect(await paymentStatus(first.orderId)).toBe('PAID');
    expect(await paymentStatus(second.orderId)).toBe('UNPAID');
  });

  it('cancels at Stripe a payment that has an intent but lost the race for the reader', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const readerId = reader();
    const first = await fixture(readerId);
    const second = await fixture(readerId);
    // Two terminals press Pay at the same moment: both intents are made while the reader
    // is free, then the first payment takes the reader.
    sim.state.during = {
      at: 'CREATE',
      run: () => gateway.start(location, first.intent, context()),
    };
    expect(await gateway.start(location, second.intent, context())).toMatchObject({
      state: 'READER_BUSY',
    });
    expect(await gateway.status(location, first.id)).toMatchObject({ phase: 'WAITING' });
    expect((await attempt(second.id)).provider_ref).not.toBeNull();
    expect(await claim(second.id)).toBeUndefined();
    expect(await gateway.status(location, second.id)).toMatchObject({ phase: 'READER_BUSY' });
    // Cancelled at Stripe without the reader: no reader cancel, no presentation.
    expect(await gateway.cancel(location, second.id, context())).toMatchObject({
      state: 'CANCELLED',
    });
    expect(sim.callsFor(second.id)).toEqual(['CREATE', 'CANCEL_INTENT']);
    expect((await attempt(second.id)).state).toBe('CANCELLED');
    // The first customer's prompt is untouched and their card goes through.
    expect(await gateway.advance(location, first.id)).toMatchObject({ state: 'WAITING' });
    sim.tap('approve');
    expect(await gateway.advance(location, first.id)).toMatchObject({
      state: 'CAPTURED',
      readerReleased: true,
    });
    expect(await paymentStatus(first.orderId)).toBe('PAID');
  });

  it('a cancel that arrives while the payment is starting is never followed by a card prompt', async () => {
    const recovery = new CheckoutRecoveryStore(db, clock, systemIdGen);
    // The cashier cancels while Stripe is making the intent: cancelled at Stripe, no prompt.
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    sim.state.during = {
      at: 'CREATE',
      run: () => recovery.requestCancel(location, f.id, context()),
    };
    expect(await gateway.start(location, f.intent, context())).toMatchObject({
      state: 'CANCELLED',
    });
    expect(sim.callsFor(f.id)).toEqual(['CREATE', 'CANCEL_INTENT']);
    expect(await claim(f.id)).toBeUndefined();

    // The cancel lands after the reader was taken, while Stripe is being read.
    const g = await fixture(reader());
    sim.state.during = {
      at: 'READ_INTENT',
      run: () => recovery.requestCancel(location, g.id, context()),
    };
    expect(await gateway.start(location, g.intent, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(sim.callsFor(g.id)).not.toContain('PROCESS');

    // The cancel lands at the last moment before the prompt: the database refuses the
    // presentation, and the next pass cancels.
    const h = await fixture(reader());
    sim.state.during = {
      at: 'READ_READER',
      run: () => recovery.requestCancel(location, h.id, context()),
    };
    expect(await gateway.start(location, h.intent, context())).toMatchObject({ state: 'UNKNOWN' });
    expect(sim.callsFor(h.id)).not.toContain('PROCESS');
    await expect(
      new PaymentOperationStore(db, clock, systemIdGen).prepare(location, {
        attemptId: h.id,
        kind: 'PROCESS',
        key: `${h.id}:PROCESS:1`,
        adapterVersion: 'fixture-v1',
      }),
    ).rejects.toThrow(/cancel request/);
    expect(await gateway.advance(location, h.id)).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(sim.callsFor(h.id)).not.toContain('PROCESS');
  });

  it('a whole cancel that overtakes the first request leaves nothing behind', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    // The first request is slow; the cashier cancels meanwhile and is done at once. Then
    // Stripe's answer arrives with a new intent: it is never bound, presented or paid.
    sim.state.during = { at: 'CREATE', run: () => gateway.cancel(location, f.id, context()) };
    await gateway.start(location, f.intent, context());
    expect(sim.exists(f.id)).toBe(true);
    expect(await attempt(f.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
    expect(await claim(f.id)).toBeUndefined();
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'CANCELLED' });
    expect(sim.callsFor(f.id)).toEqual(['CREATE']);
    expect(await gateway.status(location, f.id)).toMatchObject({
      phase: 'CANCELLED',
      readerHeld: false,
      exception: null,
    });
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
  });

  it('the database cancels an attempt without an intent only on a staff request', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    sim.state.down = true;
    await gateway.start(location, f.intent, context());
    // The store's own release, with every other rule met but nobody having asked.
    const attempts = new PaymentAttemptStore(db, clock, systemIdGen);
    await expect(attempts.releaseUnpresented(location, f.id)).rejects.toThrow(/only on request/);
    expect((await attempt(f.id)).state).toBe('RESERVED');
    await new CheckoutRecoveryStore(db, clock, systemIdGen).requestCancel(
      location,
      f.id,
      context(),
    );
    await attempts.releaseUnpresented(location, f.id);
    expect(await attempt(f.id)).toEqual({ state: 'CANCELLED', provider_ref: null });
  });

  /** Two different answers saved for one operation of this attempt. */
  async function conflict(id: string, time: FakeClock, kind: 'PROCESS' | 'CANCEL_READER') {
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const key = `${id}:${kind}:1`;
    const existing = await db
      .selectFrom('payment_operations')
      .select('id')
      .where('attempt_id', '=', id)
      .where('operation_key', '=', key)
      .executeTakeFirst();
    const op =
      existing ??
      (await journal.prepare(location, {
        attemptId: id,
        kind,
        key,
        adapterVersion: 'fixture-v1',
      }));
    const reference = (await attempt(id)).provider_ref ?? '';
    const sends = await db
      .selectFrom('payment_operation_sends')
      .select('id')
      .where('operation_id', '=', op.id)
      .orderBy('ordinal')
      .execute();
    let firstSend = sends[0]?.id;
    if (firstSend === undefined) {
      const claimed = await journal.claim(location, op.id);
      if (claimed.state !== 'SEND') throw new Error('expected a send');
      firstSend = claimed.sendId;
    }
    time.advanceSeconds(61);
    const second = await journal.claim(location, op.id);
    if (second.state !== 'SEND') throw new Error('expected a resend');
    await journal.complete(location, op.id, firstSend, {
      kind: 'READER',
      reference,
      action: 'WAITING',
      failure: null,
    });
    await journal.complete(location, op.id, second.sendId, {
      kind: 'READER',
      reference,
      action: 'IDLE',
      failure: null,
    });
  }

  it('check with Stripe: books a capture the hub could not see because its receipts conflicted', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-11T20:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    sim.state.loseNext = 'PROCESS';
    await gateway.start(location, f.intent, context());
    await conflict(f.id, time, 'PROCESS');
    // The customer tapped and was charged; the hub is stuck on its two answers.
    sim.tap('approve');
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'EXCEPTION' });
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'RESERVED',
      exception: 'CONFLICTING_RECEIPTS',
    });
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
    // A manager asks Stripe now: the answer is saved and the payment is booked once.
    expect(await gateway.reconcile(location, f.id)).toMatchObject({
      provider: 'CAPTURED',
      state: 'CAPTURED',
    });
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    expect(await gateway.reconcile(location, f.id)).toMatchObject({
      provider: 'CAPTURED',
      state: 'CAPTURED',
    });
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
  });

  it('check with Stripe on a healthy waiting payment changes nothing', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    await gateway.start(location, f.intent, context());
    const calls = sim.callsFor(f.id).length;
    expect(await gateway.reconcile(location, f.id)).toMatchObject({
      provider: 'PENDING',
      state: 'WAITING',
    });
    expect(sim.callsFor(f.id)).toHaveLength(calls);
    // Stripe unreachable: says so, decides nothing.
    sim.state.down = true;
    expect(await gateway.reconcile(location, f.id)).toMatchObject({ provider: null });
    expect((await attempt(f.id)).state).toBe('RESERVED');
  });

  it('with conflicting receipts a cancel still goes through, and Stripe has the last word', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-11T21:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    sim.state.loseNext = 'PROCESS';
    await gateway.start(location, f.intent, context());
    await conflict(f.id, time, 'PROCESS');
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'EXCEPTION' });
    expect(await gateway.exceptional(location, 1000)).toContain(f.id);
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect((await attempt(f.id)).state).toBe('CANCELLED');
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
    // Settled: a finished payment is no exception, whatever its steps went through.
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      exception: null,
    });
    expect(await gateway.exceptional(location, 1000)).not.toContain(f.id);

    // The same, but the card was approved before the cancel arrived: the payment stands.
    const g = await fixture(reader(), time);
    sim.state.loseNext = 'PROCESS';
    await gateway.start(location, g.intent, context());
    await conflict(g.id, time, 'PROCESS');
    sim.set(g.id, 'CAPTURED');
    expect(await gateway.cancel(location, g.id, context())).toMatchObject({ state: 'CAPTURED' });
    expect(await paymentStatus(g.orderId)).toBe('PAID');
  });

  it('a cancel finishes at Stripe even when the reader cancel gets no answer', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-12T08:00:00Z');
    const gateway = gatewayFor(sim, time);
    const readerId = reader();
    const f = await fixture(readerId, time);
    await gateway.start(location, f.intent, context());
    // The internet is down: nothing is decided from silence, the payment stays open.
    sim.state.down = true;
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({ state: 'UNKNOWN' });
    expect((await attempt(f.id)).state).toBe('RESERVED');
    // Stripe is back, but the reader dropped offline: its cancel fails and its prompt stays.
    sim.state.down = false;
    sim.state.failing.add('CANCEL_READER');
    expect(await gateway.advance(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      readerReleased: false,
    });
    expect(sim.callsFor(f.id).slice(-2)).toEqual(['CANCEL_READER', 'CANCEL_INTENT']);
    // The money side is settled: nothing was charged, the order can be paid another way,
    // and the payment is no exception. Only the reader still belongs to it.
    expect(await paymentStatus(f.orderId)).toBe('UNPAID');
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      phase: 'CANCELLED',
      readerHeld: true,
      exception: null,
    });
    expect(await gateway.exceptional(location, 1000)).not.toContain(f.id);
    expect(await gateway.pending(location, 1000)).toContain(f.id);
    const next = await fixture(readerId, time);
    expect(await gateway.start(location, next.intent, context())).toMatchObject({
      state: 'READER_BUSY',
    });
    // The reader comes back: the hub's next try clears it and releases it by itself.
    sim.state.failing.clear();
    time.advanceSeconds(61);
    expect(await gateway.advance(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(await gateway.advance(location, next.id)).toMatchObject({ state: 'WAITING' });
  });

  it('waits for a reader cancel another pass is sending before it cancels the intent', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    await gateway.start(location, f.intent, context());
    // While the reader cancel is on its way, a second pass (the background one) looks at
    // the payment: it leaves the intent alone, so the reader is cleared first when it can be.
    let second: unknown;
    let seen: (string | undefined)[] = [];
    sim.state.during = {
      at: 'CANCEL_READER',
      run: async () => {
        second = await gateway.advance(location, f.id);
        seen = sim.callsFor(f.id);
      },
    };
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(second).toMatchObject({ state: 'UNKNOWN' });
    expect(seen).not.toContain('CANCEL_INTENT');
    expect(sim.callsFor(f.id)).toEqual(['CREATE', 'PROCESS', 'CANCEL_READER', 'CANCEL_INTENT']);
  });

  it('a reader cancel with two different answers does not keep the payment open either', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-12T10:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    // The hub holds two answers for the reader cancel and may not send it again.
    await conflict(f.id, time, 'CANCEL_READER');
    const before = cancelTries(sim, f.id);
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: false,
    });
    expect(cancelTries(sim, f.id)).toBe(before);
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      readerHeld: true,
      exception: null,
    });
    // Its reader is a manager's to release, once it shows no payment.
    sim.clear();
    const first = await gateway.releaseReader(location, f.id, actor);
    expect(first).toMatchObject({ released: false, reason: 'CANCEL_IN_FLIGHT' });
    time.advance(new Date(first.retryAt ?? '').getTime() - time.now().getTime());
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: true,
      reason: 'RELEASED',
    });
  });

  it('a cancel waits for a presentation that may still reach the reader, and none is sent after it', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-12T09:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    // The presentation was sent and never answered; the reader shows nothing (yet).
    sim.state.failing.add('PROCESS');
    expect(await gateway.start(location, f.intent, context())).toMatchObject({ state: 'UNKNOWN' });
    sim.state.failing.clear();
    // Clearing the reader now could clear nothing and let that prompt appear afterwards,
    // with no cancel left to clear it: the cancel waits for the presentation's lease.
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({ state: 'UNKNOWN' });
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'UNKNOWN' });
    expect(sim.callsFor(f.id)).toEqual(['CREATE', 'PROCESS']);
    // The lease is over. The database sends that presentation to nobody now.
    time.advanceSeconds(61);
    const presentation = await db
      .selectFrom('payment_operations')
      .select('id')
      .where('attempt_id', '=', f.id)
      .where('kind', '=', 'PROCESS')
      .executeTakeFirstOrThrow();
    await expect(
      new PaymentOperationStore(db, time, systemIdGen).claim(location, presentation.id),
    ).rejects.toThrow(/cancel request/);
    expect(await gateway.advance(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(sim.callsFor(f.id)).toEqual(['CREATE', 'PROCESS', 'CANCEL_READER', 'CANCEL_INTENT']);
  });

  it('a cancel does not wait when the reader already shows the prompt whose answer was lost', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    sim.state.loseNext = 'PROCESS';
    expect(await gateway.start(location, f.intent, context())).toMatchObject({ state: 'UNKNOWN' });
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
    expect(sim.callsFor(f.id)).toEqual(['CREATE', 'PROCESS', 'CANCEL_READER', 'CANCEL_INTENT']);
  });

  it('a cancel right after a decline does not wait: that presentation was answered', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    await gateway.start(location, f.intent, context());
    sim.tap('decline');
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'DECLINED' });
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: true,
    });
  });

  it('a card approved in the same instant as the cancel is booked, never cancelled', async () => {
    const sim = stripe();
    const gateway = gatewayFor(sim);
    const f = await fixture(reader());
    await gateway.start(location, f.intent, context());
    sim.state.failing.add('CANCEL_READER');
    // The customer taps while the hub's cancel is on its way to Stripe: Stripe refuses it.
    sim.state.during = {
      at: 'CANCEL_INTENT',
      run: () => {
        sim.tap('approve');
        return Promise.resolve();
      },
    };
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({ state: 'UNKNOWN' });
    expect(await gateway.advance(location, f.id)).toMatchObject({ state: 'CAPTURED' });
    expect(await paymentStatus(f.orderId)).toBe('PAID');
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
  });

  it('after a day without an answer the hub stops sending the reader cancel; the payment stays settled', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-12T12:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    sim.state.failing.add('CANCEL_READER');
    await gateway.cancel(location, f.id, context());
    time.advance(24 * 60 * 60 * 1000);
    const before = sim.callsFor(f.id).length;
    expect(await gateway.advance(location, f.id)).toMatchObject({
      state: 'CANCELLED',
      readerReleased: false,
    });
    expect(sim.callsFor(f.id)).toHaveLength(before);
    // A finished payment is never an exception: only its reader needs a manager.
    expect(await gateway.status(location, f.id)).toMatchObject({
      readerHeld: true,
      exception: null,
    });
    expect(await gateway.exceptional(location, 1000)).not.toContain(f.id);
  });

  const cancelTries = (sim: ReturnType<typeof stripe>, id: string) =>
    sim.callsFor(id).filter((c) => c === 'CANCEL_READER').length;

  it('a manager releases a reader whose cancel never gets an answer: stopped first, released ten minutes later', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-13T08:00:00Z');
    const gateway = gatewayFor(sim, time);
    const readerId = reader();
    const f = await fixture(readerId, time);
    await gateway.start(location, f.intent, context());
    // Open payment, waiting for a card: never released.
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: false,
      reason: 'PAYMENT_OPEN',
    });
    // Cancelled at Stripe. The reader's own cancel fails every time it is sent, and the
    // background pass keeps sending it, minute after minute.
    sim.state.failing.add('CANCEL_READER');
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: false,
    });
    for (let minute = 0; minute < 5; minute++) {
      time.advanceSeconds(61);
      expect(await gateway.advance(location, f.id)).toMatchObject({ readerReleased: false });
    }
    expect(cancelTries(sim, f.id)).toBe(6);
    // Another order cannot use the reader.
    const next = await fixture(readerId, time);
    expect(await gateway.start(location, next.intent, context())).toMatchObject({
      state: 'READER_BUSY',
    });
    // The database refuses a release nobody with authority recorded.
    const idle = await db
      .selectFrom('checkout_observations')
      .select('id')
      .where('attempt_id', '=', f.id)
      .where(sql<boolean>`result->>'kind'='READER' AND result->>'action'='IDLE'`)
      .orderBy('ordinal', 'desc')
      .executeTakeFirstOrThrow();
    await expect(
      db
        .updateTable('checkout_reader_claims')
        .set({ release_observation_id: idle.id })
        .where('attempt_id', '=', f.id)
        .execute(),
    ).rejects.toThrow(/Reader release needs/);
    // While the dead prompt is on the reader a cancel could yet be what clears it:
    // nothing is released, and the hub keeps trying.
    time.advanceSeconds(61);
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: false,
      reason: 'READER_NOT_IDLE',
    });
    expect(cancelTries(sim, f.id)).toBe(7);
    // The prompt is gone and the reader reads idle, so its cancel is pointless. The first
    // press now stops it for good, and the release waits until the last one sent cannot
    // arrive any more.
    sim.clear();
    time.advanceSeconds(61);
    const first = await gateway.releaseReader(location, f.id, actor);
    expect(first).toMatchObject({ released: false, reason: 'CANCEL_IN_FLIGHT' });
    const stopped = cancelTries(sim, f.id);
    expect(stopped).toBe(8);
    const retryAt = new Date(first.retryAt ?? '').getTime();
    expect(retryAt).toBe(time.now().getTime() + 11 * 60_000);
    for (let minute = 0; minute < 10; minute++) {
      time.advanceSeconds(61);
      expect(await gateway.advance(location, f.id)).toMatchObject({ readerReleased: false });
    }
    expect(cancelTries(sim, f.id)).toBe(stopped);
    // One second early: refused with the same time. On time: released.
    time.advance(retryAt - 1000 - time.now().getTime());
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: false,
      reason: 'CANCEL_IN_FLIGHT',
      retryAt: first.retryAt,
    });
    time.advance(1000);
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: true,
      reason: 'RELEASED',
    });
    expect(cancelTries(sim, f.id)).toBe(stopped);
    expect(await gateway.status(location, f.id)).toMatchObject({
      readerHeld: false,
      exception: null,
    });
    expect(
      await db
        .selectFrom('checkout_reader_releases')
        .select(['released_by', 'device_id'])
        .where('attempt_id', '=', f.id)
        .execute(),
    ).toEqual([{ released_by: actor.employeeId, device_id: actor.deviceId }]);
    expect(
      await db
        .selectFrom('audit_logs')
        .select(['action', 'actor_employee_id'])
        .where('target_id', '=', f.id)
        .orderBy('occurred_at')
        .orderBy('action')
        .execute(),
    ).toEqual([
      { action: 'CARD_READER_CANCEL_STOPPED', actor_employee_id: actor.employeeId },
      { action: 'CARD_READER_RELEASED', actor_employee_id: actor.employeeId },
    ]);
    // Asked again: nothing to do. And the waiting order now gets the reader.
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: true,
      reason: 'NOT_HELD',
    });
    expect(await gateway.advance(location, next.id)).toMatchObject({ state: 'WAITING' });
  });

  it('never releases a reader that still shows a prompt or cannot be read, and stops nothing then', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-14T08:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    sim.state.failing.add('CANCEL_READER');
    expect(await gateway.cancel(location, f.id, context())).toMatchObject({
      state: 'CANCELLED',
      readerReleased: false,
    });
    // The dead prompt is still on the reader: a cancel could yet be what clears it.
    time.advanceMinutes(30);
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: false,
      reason: 'READER_NOT_IDLE',
    });
    // Stripe unreachable: no fresh reading, no release.
    sim.state.down = true;
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: false,
      reason: 'PROVIDER_UNREACHABLE',
    });
    expect(
      await db
        .selectFrom('payment_operation_blocks as b')
        .innerJoin('payment_operations as o', 'o.id', 'b.operation_id')
        .select('b.reason')
        .where('o.attempt_id', '=', f.id)
        .execute(),
    ).toEqual([]);
    // The reader answers its cancel at last: the ordinary release, no manager record.
    sim.state.down = false;
    sim.state.failing.clear();
    time.advanceSeconds(61);
    expect(await gateway.releaseReader(location, f.id, actor)).toEqual({
      released: true,
      reason: 'RELEASED',
    });
    expect(
      await db
        .selectFrom('checkout_reader_releases')
        .select('attempt_id')
        .where('attempt_id', '=', f.id)
        .execute(),
    ).toEqual([]);
  });

  /** A cancelled payment that still holds its reader: the reader cancel was sent, never answered. */
  async function heldAfterCancel(time: FakeClock) {
    const sim = stripe();
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    sim.state.failing.add('CANCEL_READER');
    await gateway.cancel(location, f.id, context());
    const op = await db
      .selectFrom('payment_operations')
      .select('id')
      .where('attempt_id', '=', f.id)
      .where('kind', '=', 'CANCEL_READER')
      .executeTakeFirstOrThrow();
    const sent = await db
      .selectFrom('payment_operation_sends')
      .select('lease_until')
      .where('operation_id', '=', op.id)
      .orderBy('ordinal', 'desc')
      .executeTakeFirstOrThrow();
    const settled = new Date(sent.lease_until).getTime() + 10 * 60_000;
    return {
      id: f.id,
      op: op.id,
      settled,
      to: (at: number) => time.advance(at - time.now().getTime()),
    };
  }
  const idleReading = async (id: string, time: FakeClock) =>
    (
      await new CheckoutRecoveryStore(db, time, systemIdGen).observe(
        location,
        id,
        `reader:${systemIdGen.next()}`,
        {
          kind: 'READER',
          reference: (await attempt(id)).provider_ref ?? '',
          action: 'IDLE',
          failure: null,
        },
      )
    ).id;
  const stop = (operationId: string, at: Date) =>
    db
      .insertInto('payment_operation_blocks')
      .values({ operation_id: operationId, reason: 'MANAGER_STOPPED', recorded_at: at })
      .execute();
  const record = (id: string, observationId: string, at: Date) =>
    db
      .insertInto('checkout_reader_releases')
      .values({
        attempt_id: id,
        location_id: location,
        observation_id: observationId,
        released_by: actor.employeeId,
        device_id: actor.deviceId,
        recorded_at: at,
      })
      .execute();
  const release = (id: string, observationId: string) =>
    db
      .updateTable('checkout_reader_claims')
      .set({ release_observation_id: observationId })
      .where('attempt_id', '=', id)
      .execute();

  it('the database itself holds a manager release to its rules', async () => {
    const refused = /Reader release needs/;
    // One second inside ten minutes of the last lease: refused, even stopped and recorded.
    {
      const time = fakeClock('2026-11-16T08:00:00Z');
      const h = await heldAfterCancel(time);
      await stop(h.op, time.now());
      h.to(h.settled - 1000);
      const proof = await idleReading(h.id, time);
      await record(h.id, proof, time.now());
      await expect(release(h.id, proof)).rejects.toThrow(refused);
    }
    // Ten minutes on, but the cancel was never stopped (it could be sent again): refused.
    {
      const time = fakeClock('2026-11-16T09:00:00Z');
      const h = await heldAfterCancel(time);
      h.to(h.settled);
      const proof = await idleReading(h.id, time);
      await record(h.id, proof, time.now());
      await expect(release(h.id, proof)).rejects.toThrow(refused);
    }
    // A reading taken more than a minute before the manager's record is not fresh: refused.
    {
      const time = fakeClock('2026-11-16T10:00:00Z');
      const h = await heldAfterCancel(time);
      await stop(h.op, time.now());
      h.to(h.settled);
      const proof = await idleReading(h.id, time);
      time.advanceSeconds(61);
      await record(h.id, proof, time.now());
      await expect(release(h.id, proof)).rejects.toThrow(refused);
    }
    // A record for another reading does not cover this one: refused.
    {
      const time = fakeClock('2026-11-16T11:00:00Z');
      const h = await heldAfterCancel(time);
      await stop(h.op, time.now());
      h.to(h.settled);
      const recorded = await idleReading(h.id, time);
      const other = await idleReading(h.id, time);
      await record(h.id, recorded, time.now());
      await expect(release(h.id, other)).rejects.toThrow(refused);
    }
    // Stopped, exactly ten minutes on, a fresh idle reading, recorded: released.
    {
      const time = fakeClock('2026-11-16T12:00:00Z');
      const h = await heldAfterCancel(time);
      await stop(h.op, time.now());
      h.to(h.settled);
      const proof = await idleReading(h.id, time);
      await record(h.id, proof, time.now());
      await release(h.id, proof);
      expect((await claim(h.id))?.release_observation_id).toBe(proof);
    }
    // An open payment keeps its reader whatever is recorded.
    {
      const time = fakeClock('2026-11-16T13:00:00Z');
      const sim = stripe();
      const f = await fixture(reader(), time);
      await gatewayFor(sim, time).start(location, f.intent, context());
      const proof = await idleReading(f.id, time);
      await record(f.id, proof, time.now());
      await expect(release(f.id, proof)).rejects.toThrow(refused);
      // And only a reader cancel can be stopped by a manager.
      const presentation = await db
        .selectFrom('payment_operations')
        .select('id')
        .where('attempt_id', '=', f.id)
        .where('kind', '=', 'PROCESS')
        .executeTakeFirstOrThrow();
      await expect(stop(presentation.id, time.now())).rejects.toThrow(/Only a reader cancel/);
    }
  });

  it('frees the reader of a payment Stripe captured even while the books do not show it', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-15T08:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    const recovery = new CheckoutRecoveryStore(db, time, systemIdGen);
    const reference = (await attempt(f.id)).provider_ref ?? '';
    const reading = (action: 'IDLE' | 'WAITING') =>
      recovery.observe(location, f.id, `reader:${systemIdGen.next()}`, {
        kind: 'READER',
        reference,
        action,
        failure: null,
      });
    // An open payment keeps its reader, whatever the reader says.
    expect(
      await recovery.managerRelease(location, f.id, actor, (await reading('IDLE')).id),
    ).toEqual({ released: false, reason: 'PAYMENT_OPEN' });
    // Stripe's capture is on file but not booked (the stuck case): final at Stripe.
    await recovery.observe(location, f.id, `poll:${systemIdGen.next()}`, {
      kind: 'INTENT',
      reference,
      state: 'CAPTURED',
      receivedCents: f.intent.baseCents,
    });
    expect(
      await recovery.managerRelease(location, f.id, actor, (await reading('WAITING')).id),
    ).toEqual({ released: false, reason: 'READER_NOT_IDLE' });
    expect(
      await recovery.managerRelease(location, f.id, actor, (await reading('IDLE')).id),
    ).toEqual({ released: true, reason: 'RELEASED' });
    // Only the reader was freed: the payment itself is still to be booked.
    expect((await attempt(f.id)).state).toBe('RESERVED');
    expect(typeof (await claim(f.id))?.release_observation_id).toBe('string');
    // The reader may serve the next customer now: nothing more is sent to it for this
    // payment, whatever a stalled pass still tries.
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const late = await journal.prepare(location, {
      attemptId: f.id,
      kind: 'CANCEL_READER',
      key: `${f.id}:CANCEL_READER:1`,
      adapterVersion: 'fixture-v1',
    });
    await expect(journal.claim(location, late.id)).rejects.toThrow(/released/);
  });

  it('a stopped reader cancel is not a payment exception: the capture that is not booked stays the reason', async () => {
    const sim = stripe();
    const time = fakeClock('2026-11-17T08:00:00Z');
    const gateway = gatewayFor(sim, time);
    const f = await fixture(reader(), time);
    await gateway.start(location, f.intent, context());
    const recovery = new CheckoutRecoveryStore(db, time, systemIdGen);
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    // A reader cancel was sent and never answered; Stripe's capture is on file, not booked.
    const cancel = await journal.prepare(location, {
      attemptId: f.id,
      kind: 'CANCEL_READER',
      key: `${f.id}:CANCEL_READER:1`,
      adapterVersion: 'fixture-v1',
    });
    expect((await journal.claim(location, cancel.id)).state).toBe('SEND');
    await recovery.observe(location, f.id, `poll:${systemIdGen.next()}`, {
      kind: 'INTENT',
      reference: (await attempt(f.id)).provider_ref ?? '',
      state: 'CAPTURED',
      receivedCents: f.intent.baseCents,
    });
    expect(
      await recovery.managerRelease(location, f.id, actor, await idleReading(f.id, time)),
    ).toMatchObject({ released: false, reason: 'CANCEL_IN_FLIGHT' });
    // The manager still sees why it is listed, and can press Release reader again.
    expect(await gateway.status(location, f.id)).toMatchObject({
      state: 'RESERVED',
      exception: 'CAPTURE_NOT_APPLIED',
      readerHeld: true,
    });
    expect(await gateway.exceptional(location, 1000)).not.toContain(f.id);
    expect(await gateway.pending(location, 1000)).toContain(f.id);
    time.advanceMinutes(11);
    expect(
      await recovery.managerRelease(location, f.id, actor, await idleReading(f.id, time)),
    ).toEqual({ released: true, reason: 'RELEASED' });
  });
});
