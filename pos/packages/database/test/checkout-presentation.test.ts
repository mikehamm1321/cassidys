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
import { PaymentCheckoutGateway, retryRefusal } from '../src/accounting/checkout-gateway';
import { CheckoutRecoveryStore } from '../src/accounting/checkout-recovery';
import { PaymentOperationStore } from '../src/accounting/payment-operations';

/**
 * M6-T03a2b5a: a declined card may be presented again on the SAME intent only after
 * reconciliation proves the decline and staff explicitly ask (PAYMENTS_SPEC). Each
 * presentation is its own durable PROCESS generation; nothing creates a new charge.
 * The simulator below behaves like Stripe's idempotent API: a repeated key replays
 * the stored reply, and the reader's failed action stays visible until the next
 * process_payment_intent replaces it.
 */
const base = testDatabaseBaseUrl();

interface Simulator {
  transport: PaymentOperationTransport;
  keys: string[];
  /** How many times the reader actually started a presentation. */
  presented(): number;
  /** The customer taps; `decline` makes the reader report card_declined. */
  tap(outcome: 'decline' | 'approve'): void;
  /** Lose the reply of the next PROCESS (Stripe still performs and stores it). */
  loseNextProcessReply(): void;
  /** The next PROCESS never reaches Stripe (network down before the request). */
  dropNextProcess(): void;
}

function simulator(reference: string, capturedCents: number): Simulator {
  const replies = new Map<string, PaymentOperationResult>();
  const keys: string[] = [];
  let intent: 'PENDING' | 'CAPTURED' = 'PENDING';
  let action: 'IDLE' | 'WAITING' = 'IDLE';
  let failure: 'DECLINED' | null = null;
  let loseNext = false;
  let dropNext = false;
  let presentations = 0;
  const reader = (): PaymentOperationResult => ({ kind: 'READER', reference, action, failure });
  const intentResult = (): PaymentOperationResult => ({
    kind: 'INTENT',
    reference,
    state: intent,
    receivedCents: intent === 'CAPTURED' ? capturedCents : 0,
  });
  return {
    keys,
    presented: () => presentations,
    tap(outcome) {
      if (action !== 'WAITING') throw new Error('Nothing is waiting on the reader');
      action = 'IDLE';
      if (outcome === 'decline') failure = 'DECLINED';
      else {
        failure = null;
        intent = 'CAPTURED';
      }
    },
    loseNextProcessReply() {
      loseNext = true;
    },
    dropNextProcess() {
      dropNext = true;
    },
    transport: {
      execute(command) {
        keys.push(command.key);
        const saved = replies.get(command.key);
        if (saved) return Promise.resolve(saved);
        if (command.kind === 'PROCESS' && dropNext) {
          dropNext = false;
          return Promise.reject(new Error('Network down before the request'));
        }
        let result: PaymentOperationResult;
        if (command.kind === 'CREATE') result = intentResult();
        else if (command.kind === 'PROCESS') {
          if (intent !== 'PENDING' || action === 'WAITING') throw new Error('Refused presentation');
          action = 'WAITING';
          failure = null;
          presentations += 1;
          result = reader();
        } else throw new Error(`Unexpected ${command.kind}`);
        replies.set(command.key, result);
        if (command.kind === 'PROCESS' && loseNext) {
          loseNext = false;
          throw new Error('Lost process reply');
        }
        return Promise.resolve(result);
      },
      observeIntent: () => Promise.resolve(intentResult()),
      observeReader: () => Promise.resolve(reader()),
    },
  };
}

describe.skipIf(!base)('declined card presentation retry (M6-T03a2b5a)', () => {
  let db: Db, menuId: string, orders: OrderStore, recovery: CheckoutRecoveryStore;
  const location = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const context = () => ({ actor, key: systemIdGen.next(), canCollect: true });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_checkout_presentation');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    recovery = new CheckoutRecoveryStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** A READY delivery order (the card-capture path accepted today) and its card intent. */
  async function fixture(baseCents = 4250) {
    const orderId = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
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
      occurredAt: clock.now(),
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
        // One reader per test: reader ownership is exclusive across attempts.
        readerId: `reader-${systemIdGen.next()}`,
      },
    };
    return { intent, context: context() };
  }

  function gatewayFor(sim: Simulator, time: FakeClock = clock) {
    return new PaymentCheckoutGateway(db, time, systemIdGen, () => ({
      adapterVersion: 'fixture-v1',
      transport: sim.transport,
    }));
  }

  /** Started and declined once: the state a cashier sees before pressing Retry. */
  async function declined(reference: string, time: FakeClock = clock) {
    const f = await fixture();
    const sim = simulator(reference, f.intent.baseCents);
    const gateway = gatewayFor(sim, time);
    await gateway.start(location, f.intent, f.context);
    sim.tap('decline');
    expect(await gateway.advance(location, f.intent.attemptId)).toMatchObject({
      state: 'DECLINED',
    });
    return { f, sim, gateway, id: f.intent.attemptId };
  }

  const processKeys = (sim: Simulator) => [
    ...new Set(sim.keys.filter((k) => k.includes(':PROCESS:'))),
  ];
  const requests = (attemptId: string) =>
    db
      .selectFrom('checkout_presentation_requests')
      .selectAll()
      .where('attempt_id', '=', attemptId)
      .orderBy('generation')
      .execute();
  const observations = (attemptId: string) =>
    db
      .selectFrom('checkout_observations')
      .selectAll()
      .where('attempt_id', '=', attemptId)
      .orderBy('ordinal')
      .execute();
  const insertRequest = (
    id: string,
    values: { generation: number; reader: string; intent: string },
  ) =>
    db
      .insertInto('checkout_presentation_requests')
      .values({
        attempt_id: id,
        location_id: location,
        generation: values.generation,
        request_key: systemIdGen.next(),
        actor: JSON.stringify(actor),
        reader_observation_id: values.reader,
        intent_observation_id: values.intent,
        recorded_at: clock.now(),
      })
      .execute();
  /** The latest observation matching `pick`, for building forged requests. */
  async function latest(id: string, pick: (r: PaymentOperationResult) => boolean) {
    const found = (await observations(id))
      .filter((o) => pick(o.result as PaymentOperationResult))
      .at(-1);
    if (found === undefined) throw new Error('missing observation');
    return found;
  }

  it('presents again on the same intent after a proven decline and staff action, then captures once', async () => {
    const f = await fixture();
    const sim = simulator('pi_decline_then_approve', f.intent.baseCents);
    const gateway = gatewayFor(sim);
    expect(await gateway.start(location, f.intent, f.context)).toMatchObject({ state: 'WAITING' });
    expect(await gateway.status(location, f.intent.attemptId)).toMatchObject({
      phase: 'WAITING',
      presentations: 1,
      generation: 1,
      canRetry: false,
      canCancel: true,
    });

    sim.tap('decline');
    expect(await gateway.advance(location, f.intent.attemptId)).toMatchObject({
      state: 'DECLINED',
    });
    // Polling a declined attempt again never re-presents on its own.
    expect(await gateway.advance(location, f.intent.attemptId)).toMatchObject({
      state: 'DECLINED',
    });
    expect(processKeys(sim)).toEqual([`${f.intent.attemptId}:PROCESS:1`]);
    expect(await gateway.status(location, f.intent.attemptId)).toMatchObject({
      phase: 'DECLINED',
      canRetry: true,
      exception: null,
    });

    await expect(
      gateway.retryPresentation(
        location,
        f.intent.attemptId,
        { ...context(), canCollect: false },
        1,
      ),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });

    const retry = context();
    expect(await gateway.retryPresentation(location, f.intent.attemptId, retry, 1)).toMatchObject({
      state: 'WAITING',
      retried: true,
    });
    expect(processKeys(sim)).toEqual([
      `${f.intent.attemptId}:PROCESS:1`,
      `${f.intent.attemptId}:PROCESS:2`,
    ]);
    // The same staff request replays; it never becomes a third presentation.
    expect(await gateway.retryPresentation(location, f.intent.attemptId, retry, 1)).toMatchObject({
      state: 'WAITING',
      retried: true,
    });
    expect(await requests(f.intent.attemptId)).toHaveLength(1);
    expect(await gateway.status(location, f.intent.attemptId)).toMatchObject({
      phase: 'WAITING',
      presentations: 2,
      generation: 2,
      canRetry: false,
    });
    // One CREATE: the retry reused the original intent rather than making a new charge.
    expect(sim.keys.filter((k) => k.includes(':CREATE:'))).toHaveLength(1);
    expect(sim.presented()).toBe(2);

    sim.tap('approve');
    expect(await gateway.advance(location, f.intent.attemptId)).toMatchObject({
      state: 'CAPTURED',
    });
    const payments = await db
      .selectFrom('payments')
      .selectAll()
      .where('order_id', '=', f.intent.orderId)
      .execute();
    expect(payments).toHaveLength(1);
    expect(await gateway.status(location, f.intent.attemptId)).toMatchObject({
      state: 'CAPTURED',
      phase: 'CAPTURED',
      canRetry: false,
      canCancel: false,
    });
  });

  it('treats a second decline as final until staff act on THAT decline', async () => {
    const { sim, gateway, id } = await declined('pi_second_decline');
    expect(await gateway.retryPresentation(location, id, context(), 1)).toMatchObject({
      retried: true,
      state: 'WAITING',
    });
    sim.tap('decline');
    expect(await gateway.advance(location, id)).toMatchObject({ state: 'DECLINED' });
    expect(await gateway.status(location, id)).toMatchObject({
      phase: 'DECLINED',
      generation: 2,
      canRetry: true,
    });
    // A slow request from the cashier who saw the FIRST decline must not approve this one.
    expect(await gateway.retryPresentation(location, id, context(), 1)).toMatchObject({
      retried: false,
      state: 'DECLINED',
    });
    expect(processKeys(sim)).toHaveLength(2);
    expect(await gateway.retryPresentation(location, id, context(), 2)).toMatchObject({
      retried: true,
      state: 'WAITING',
    });
    expect(processKeys(sim)).toEqual([`${id}:PROCESS:1`, `${id}:PROCESS:2`, `${id}:PROCESS:3`]);
    expect(sim.presented()).toBe(3);
  });

  it('refuses a retry without fresh decline proof and lets recovery act on what it observed', async () => {
    const f = await fixture();
    const sim = simulator('pi_still_waiting', f.intent.baseCents);
    const gateway = gatewayFor(sim);
    await gateway.start(location, f.intent, f.context);
    // Still waiting for the customer: a retry would present twice.
    expect(
      await gateway.retryPresentation(location, f.intent.attemptId, context(), 1),
    ).toMatchObject({ state: 'WAITING', retried: false });
    expect(await requests(f.intent.attemptId)).toHaveLength(0);
    expect(processKeys(sim)).toHaveLength(1);

    // The customer approved after all: the "retry" books the capture and presents nothing.
    sim.tap('approve');
    expect(
      await gateway.retryPresentation(location, f.intent.attemptId, context(), 1),
    ).toMatchObject({ state: 'CAPTURED', retried: false });
    expect(processKeys(sim)).toHaveLength(1);
    expect(sim.presented()).toBe(1);
  });

  it('refuses a retry once cancellation was requested', async () => {
    const { sim, gateway, id } = await declined('pi_cancel_first');
    await recovery.requestCancel(location, id, context());
    await expect(gateway.retryPresentation(location, id, context(), 1)).rejects.toMatchObject({
      kind: 'NOT_DECLINED',
    });
    expect(await requests(id)).toHaveLength(0);
    expect(processKeys(sim)).toHaveLength(1);
    expect(await gateway.status(location, id)).toMatchObject({
      phase: 'CANCELLING',
      cancelRequested: true,
      canRetry: false,
      canCancel: false,
    });
  });

  it('recovers a lost presentation acknowledgement with its original key before retrying', async () => {
    const f = await fixture();
    const sim = simulator('pi_lost_ack', f.intent.baseCents);
    const time = fakeClock('2026-11-10T19:00:00Z');
    const gateway = gatewayFor(sim, time);
    sim.loseNextProcessReply();
    expect(await gateway.start(location, f.intent, f.context)).toMatchObject({ state: 'UNKNOWN' });
    sim.tap('decline');
    // Within the send lease the original PROCESS cannot be resent yet: no guess.
    expect(
      await gateway.retryPresentation(location, f.intent.attemptId, context(), 1),
    ).toMatchObject({ state: 'UNKNOWN', retried: false });
    time.advanceSeconds(61);
    expect(
      await gateway.retryPresentation(location, f.intent.attemptId, context(), 1),
    ).toMatchObject({ state: 'WAITING', retried: true });
    // PROCESS:1 sent twice with the same key (the replay), then PROCESS:2 once.
    expect(sim.keys.filter((k) => k.includes(':PROCESS:'))).toEqual([
      `${f.intent.attemptId}:PROCESS:1`,
      `${f.intent.attemptId}:PROCESS:1`,
      `${f.intent.attemptId}:PROCESS:2`,
    ]);
    expect(sim.presented()).toBe(2);
  });

  it('sends a saved retry exactly once after a crash between the request and the send', async () => {
    const time = fakeClock('2026-11-10T19:30:00Z');
    const { sim, gateway, id } = await declined('pi_crash_after_request', time);
    sim.dropNextProcess();
    expect(await gateway.retryPresentation(location, id, context(), 1)).toMatchObject({
      retried: true,
      state: 'UNKNOWN',
    });
    expect(await gateway.status(location, id)).toMatchObject({
      phase: 'PRESENTING',
      generation: 2,
      canRetry: false,
    });
    // Within the lease background recovery waits; afterwards it resends the same key.
    expect(await gateway.advance(location, id)).toMatchObject({ state: 'UNKNOWN' });
    time.advanceSeconds(61);
    expect(await gateway.advance(location, id)).toMatchObject({ state: 'WAITING' });
    expect(await gateway.advance(location, id)).toMatchObject({ state: 'WAITING' });
    expect(processKeys(sim)).toEqual([`${id}:PROCESS:1`, `${id}:PROCESS:2`]);
    expect(sim.presented()).toBe(2);
  });

  it('reports the same request submitted twice at once as one retry, presented once', async () => {
    const { sim, id } = await declined('pi_double_submit');
    const same = context();
    const results = await Promise.all([
      gatewayFor(sim).retryPresentation(location, id, same, 1),
      gatewayFor(sim).retryPresentation(location, id, same, 1),
    ]);
    // Both are the cashier's one tap: both report that it caused the retry.
    expect(results.map((r) => r.retried)).toEqual([true, true]);
    expect(await requests(id)).toHaveLength(1);
    expect(sim.presented()).toBe(2);
  });

  it('the slower copy of one tap says it retried, even when its twin has already presented again (R-91)', async () => {
    // The order of events that made the test above fail on a busy machine, made on purpose:
    // the slow copy has passed its first checks, then waits on its read of the card company
    // while its twin saves the request and presents the card again.
    const { sim, id } = await declined('pi_slow_twin');
    const same = context();
    let reachedRead: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      reachedRead = resolve;
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowGateway = new PaymentCheckoutGateway(db, clock, systemIdGen, () => ({
      adapterVersion: 'fixture-v1',
      transport: {
        ...sim.transport,
        observeIntent: async (c) => {
          reachedRead();
          await gate;
          return sim.transport.observeIntent(c);
        },
      },
    }));
    const slow = slowGateway.retryPresentation(location, id, same, 1);
    try {
      await reached;
      const twin = await gatewayFor(sim).retryPresentation(location, id, same, 1);
      expect(twin.retried).toBe(true);
      expect(sim.presented()).toBe(2);
    } finally {
      // Also when a check above fails: the slow copy must not be left waiting.
      release();
    }
    // Its own request is the one that was saved: the cashier's tap did cause the retry.
    expect((await slow).retried).toBe(true);
    expect(await requests(id)).toHaveLength(1);
    expect(sim.presented()).toBe(2);
  });

  it('a different request does not claim the retry: not after it, and not while the card is being presented again', async () => {
    const { sim, id } = await declined('pi_other_request');
    const first = await gatewayFor(sim).retryPresentation(location, id, context(), 1);
    expect(first.retried).toBe(true);
    // Another press (its own key) that still saw the first decline: nothing more is presented.
    const other = await gatewayFor(sim).retryPresentation(location, id, context(), 1);
    expect(other.retried).toBe(false);
    expect(sim.presented()).toBe(2);
    // Nor does a press while the card is being presented again (no decline to retry yet).
    const early = await gatewayFor(sim).retryPresentation(location, id, context(), 2);
    expect(early.retried).toBe(false);
    expect(sim.presented()).toBe(2);
    expect(await requests(id)).toHaveLength(1);
  });

  it('maps each refusal of a retry request to what it means for the cashier', () => {
    expect(retryRefusal({ code: '23505' })).toBe('DUPLICATE');
    expect(retryRefusal({ code: 'CP004' })).toBe('NOT_NEXT_GENERATION');
    expect(retryRefusal({ code: 'CP002' })).toBe('UNRESOLVED');
    expect(retryRefusal({ code: 'CP001' })).toBe('CLOSED');
    expect(retryRefusal({ code: 'CP003' })).toBe('STALE_EVIDENCE');
    // Isolation misconfiguration (P0001), outages and non-database errors are rethrown.
    for (const error of [{ code: 'P0001' }, { code: '57P01' }, new Error('down'), null])
      expect(retryRefusal(error)).toBe('RETHROW');
  });

  it('refuses a retry request whose previous presentation has conflicting receipts (CP002)', async () => {
    const time = fakeClock('2026-11-10T22:00:00Z');
    const f = await fixture();
    const sim = simulator('pi_conflicting_ack', f.intent.baseCents);
    const gateway = gatewayFor(sim, time);
    sim.loseNextProcessReply();
    await gateway.start(location, f.intent, f.context);
    const id = f.intent.attemptId;
    // Two sends of PROCESS:1 come back with different replies: nobody may retry on top.
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const op = await db
      .selectFrom('payment_operations')
      .select('id')
      .where('operation_key', '=', `${id}:PROCESS:1`)
      .executeTakeFirstOrThrow();
    const sends = await db
      .selectFrom('payment_operation_sends')
      .select('id')
      .where('operation_id', '=', op.id)
      .execute();
    time.advanceSeconds(61);
    const second = await journal.claim(location, op.id);
    if (second.state !== 'SEND' || sends[0] === undefined) throw new Error('expected a resend');
    await journal.complete(location, op.id, sends[0].id, {
      kind: 'READER',
      reference: 'pi_conflicting_ack',
      action: 'WAITING',
      failure: null,
    });
    await journal.complete(location, op.id, second.sendId, {
      kind: 'READER',
      reference: 'pi_conflicting_ack',
      action: 'IDLE',
      failure: 'DECLINED',
    });
    sim.tap('decline');
    const reader = await recovery.observe(
      location,
      id,
      `reader:${systemIdGen.next()}`,
      { kind: 'READER', reference: 'pi_conflicting_ack', action: 'IDLE', failure: 'DECLINED' },
      undefined,
      (await latest(id, () => true)).ordinal,
    );
    const intent = await latest(id, (r) => r.kind === 'INTENT');
    await expect(
      insertRequest(id, { generation: 2, reader: reader.id, intent: intent.id }),
    ).rejects.toMatchObject({ code: 'CP002' });
    // Through the gateway the conflict surfaces as an exception, never a retry.
    expect(await gateway.retryPresentation(location, id, context(), 1)).toMatchObject({
      state: 'EXCEPTION',
      retried: false,
    });
    expect(sim.presented()).toBe(1);
  });

  it('lets only one of two concurrent retries present the next generation', async () => {
    const { sim, id } = await declined('pi_concurrent');
    const results = await Promise.all([
      gatewayFor(sim).retryPresentation(location, id, context(), 1),
      gatewayFor(sim).retryPresentation(location, id, context(), 1),
    ]);
    expect(results.filter((r) => r.retried)).toHaveLength(1);
    expect(await requests(id)).toHaveLength(1);
    expect(processKeys(sim)).toEqual([`${id}:PROCESS:1`, `${id}:PROCESS:2`]);
    expect(sim.presented()).toBe(2);
  });

  it('accepts attempt ids in any letter case without breaking keys or lookups', async () => {
    const { sim, gateway, id } = await declined('pi_upper_case');
    const upper = id.toUpperCase();
    expect(await gateway.advance(location, upper)).toMatchObject({ state: 'DECLINED' });
    expect(await gateway.status(location, upper)).toMatchObject({
      attemptId: id,
      phase: 'DECLINED',
      canRetry: true,
    });
    const retry = context();
    expect(await gateway.retryPresentation(location, upper, retry, 1)).toMatchObject({
      retried: true,
    });
    expect(await gateway.retryPresentation(location, upper, retry, 1)).toMatchObject({
      retried: true,
    });
    expect(processKeys(sim)).toEqual([`${id}:PROCESS:1`, `${id}:PROCESS:2`]);
    await expect(gateway.status(location, 'not-a-uuid')).rejects.toMatchObject({
      kind: 'NOT_FOUND',
    });
  });

  it('ignores a reader read that began before the current presentation', async () => {
    const { sim, gateway, id } = await declined('pi_stale_read');
    await gateway.retryPresentation(location, id, context(), 1);
    const receipt = await latest(id, (r) => r.kind === 'READER' && r.action === 'WAITING');
    // A slow background read of the OLD decline lands after generation 2's receipt.
    const stale = await recovery.observe(
      location,
      id,
      `reader:${systemIdGen.next()}`,
      { kind: 'READER', reference: 'pi_stale_read', action: 'IDLE', failure: 'DECLINED' },
      undefined,
      receipt.ordinal - 1,
    );
    const intent = await latest(id, (r) => r.kind === 'INTENT');
    expect(await gateway.status(location, id)).toMatchObject({
      phase: 'WAITING',
      canRetry: false,
    });
    await expect(
      insertRequest(id, { generation: 3, reader: stale.id, intent: intent.id }),
    ).rejects.toMatchObject({ code: 'CP003' });
    expect(sim.presented()).toBe(2);
  });

  it('rejects forged, stale, out-of-order and edited retry requests in the database', async () => {
    const f = await fixture();
    const sim = simulator('pi_forged', f.intent.baseCents);
    const gateway = gatewayFor(sim);
    await gateway.start(location, f.intent, f.context);
    const id = f.intent.attemptId;
    const isReader = (r: PaymentOperationResult) => r.kind === 'READER';
    const isIntent = (r: PaymentOperationResult) => r.kind === 'INTENT';
    // No decline yet: the latest reader evidence is a WAITING acknowledgement.
    await expect(
      insertRequest(id, {
        generation: 2,
        reader: (await latest(id, isReader)).id,
        intent: (await latest(id, isIntent)).id,
      }),
    ).rejects.toMatchObject({ code: 'CP003' });

    sim.tap('decline');
    await gateway.advance(location, id);
    const decline = await latest(id, (r) => r.kind === 'READER' && r.failure === 'DECLINED');
    // The intent read recorded during start began before the receipt: not fresh.
    const oldIntent = (await observations(id)).find((o) => o.observation_key.startsWith('poll:'));
    if (oldIntent === undefined) throw new Error('missing intent read');
    await expect(
      insertRequest(id, { generation: 2, reader: decline.id, intent: oldIntent.id }),
    ).rejects.toMatchObject({ code: 'CP003' });
    const freshIntent = await latest(id, isIntent);
    // Skipping a generation is refused with its own code.
    await expect(
      insertRequest(id, { generation: 3, reader: decline.id, intent: freshIntent.id }),
    ).rejects.toMatchObject({ code: 'CP004' });
    // A newer reading that is NOT a decline makes this proof stale; another decline would not.
    await recovery.observe(
      location,
      id,
      `reader:${systemIdGen.next()}`,
      { kind: 'READER', reference: 'pi_forged', action: 'IDLE', failure: 'READER_UNAVAILABLE' },
      undefined,
      (await latest(id, () => true)).ordinal,
    );
    await expect(
      insertRequest(id, { generation: 2, reader: decline.id, intent: freshIntent.id }),
    ).rejects.toMatchObject({ code: 'CP003' });

    await gateway.retryPresentation(location, id, context(), 1);
    expect(await requests(id)).toHaveLength(1);
    await expect(
      sql`UPDATE checkout_presentation_requests SET recorded_at=now() WHERE attempt_id=${id}`.execute(
        db,
      ),
    ).rejects.toThrow();
    await expect(
      sql`DELETE FROM checkout_presentation_requests WHERE attempt_id=${id}`.execute(db),
    ).rejects.toThrow();
  });

  it('refuses a retry request for an attempt that is no longer open (CP001)', async () => {
    const authorized = await declined('pi_closed_authorized');
    const decline = await latest(
      authorized.id,
      (r) => r.kind === 'READER' && r.failure === 'DECLINED',
    );
    // A non-PENDING intent was observed at some point: never present again.
    const auth = await recovery.observe(
      location,
      authorized.id,
      `poll:${systemIdGen.next()}`,
      { kind: 'INTENT', reference: 'pi_closed_authorized', state: 'AUTHORIZED', receivedCents: 0 },
      undefined,
      (await latest(authorized.id, () => true)).ordinal,
    );
    await expect(
      insertRequest(authorized.id, { generation: 2, reader: decline.id, intent: auth.id }),
    ).rejects.toMatchObject({ code: 'CP001' });

    const capturing = await declined('pi_closed_capture');
    const journal = new PaymentOperationStore(db, clock, systemIdGen);
    await journal.prepare(location, {
      attemptId: capturing.id,
      kind: 'CAPTURE',
      key: `${capturing.id}:CAPTURE:1`,
      adapterVersion: 'fixture-v1',
    });
    await expect(
      insertRequest(capturing.id, {
        generation: 2,
        reader: (await latest(capturing.id, (r) => r.kind === 'READER' && r.failure === 'DECLINED'))
          .id,
        intent: (await latest(capturing.id, (r) => r.kind === 'INTENT')).id,
      }),
    ).rejects.toMatchObject({ code: 'CP001' });
  });

  it('prepares no presentation outside the current generation key, even directly in the journal', async () => {
    const { id } = await declined('pi_journal_rule');
    const journal = new PaymentOperationStore(db, clock, systemIdGen);
    for (const key of [`${id}:PROCESS:2`, `${id}:PROCESS:anything`, systemIdGen.next()])
      await expect(
        journal.prepare(location, {
          attemptId: id,
          kind: 'PROCESS',
          key,
          adapterVersion: 'fixture-v1',
        }),
      ).rejects.toThrow(/current generation key/);
  });

  it('reports captured evidence awaiting accounting and conflicting receipts as exceptions', async () => {
    const pending = await fixture();
    const sim = simulator('pi_capture_pending', pending.intent.baseCents);
    const gateway = gatewayFor(sim);
    await gateway.start(location, pending.intent, pending.context);
    await recovery.observe(location, pending.intent.attemptId, `poll:${systemIdGen.next()}`, {
      kind: 'INTENT',
      reference: 'pi_capture_pending',
      state: 'CAPTURED',
      receivedCents: pending.intent.baseCents,
    });
    expect(await gateway.status(location, pending.intent.attemptId)).toMatchObject({
      state: 'RESERVED',
      phase: 'CAPTURED',
      exception: 'CAPTURE_NOT_APPLIED',
      canRetry: false,
      canCancel: false,
    });

    const time = fakeClock('2026-11-10T21:00:00Z');
    const conflicted = await declined('pi_conflicting', time);
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const op = await journal.prepare(location, {
      attemptId: conflicted.id,
      kind: 'CANCEL_INTENT',
      key: `${conflicted.id}:CANCEL_INTENT:1`,
      adapterVersion: 'fixture-v1',
    });
    const first = await journal.claim(location, op.id);
    time.advanceSeconds(61);
    const second = await journal.claim(location, op.id);
    if (first.state !== 'SEND' || second.state !== 'SEND') throw new Error('expected two sends');
    await journal.complete(location, op.id, first.sendId, {
      kind: 'INTENT',
      reference: 'pi_conflicting',
      state: 'PENDING',
      receivedCents: 0,
    });
    await journal.complete(location, op.id, second.sendId, {
      kind: 'INTENT',
      reference: 'pi_conflicting',
      state: 'CANCELLED',
      receivedCents: 0,
    });
    expect(await conflicted.gateway.status(location, conflicted.id)).toMatchObject({
      exception: 'CONFLICTING_RECEIPTS',
      canRetry: false,
    });
    // The manager list finds it through the same rule, whatever the attempt's state.
    expect(await conflicted.gateway.exceptional(location)).toContain(conflicted.id);
  });

  it('lists attempts needing recovery page by page and reports a blocked operation', async () => {
    const f = await fixture();
    const sim = simulator('pi_pending_list', f.intent.baseCents);
    const time = fakeClock('2026-11-10T20:00:00Z');
    const gateway = gatewayFor(sim, time);
    sim.loseNextProcessReply();
    await gateway.start(location, f.intent, f.context);
    expect(await gateway.pending(location)).toContain(f.intent.attemptId);
    // The reader finished (declined) but its acknowledgement never arrived, and the
    // unanswered presentation outlives Stripe's retry window: reconcile, never resend.
    sim.tap('decline');
    time.advanceSeconds(24 * 60 * 60);
    expect(await gateway.advance(location, f.intent.attemptId)).toMatchObject({
      state: 'UNKNOWN',
    });
    expect(await gateway.status(location, f.intent.attemptId)).toMatchObject({
      state: 'RESERVED',
      exception: 'RECONCILE_REQUIRED',
      canRetry: false,
    });
    expect(await gateway.exceptional(location)).toContain(f.intent.attemptId);
    // A healthy attempt is never listed as an exception.
    const healthy = await fixture();
    const healthySim = simulator('pi_healthy_list', healthy.intent.baseCents);
    const healthyGateway = gatewayFor(healthySim, time);
    await healthyGateway.start(location, healthy.intent, healthy.context);
    expect(await healthyGateway.exceptional(location)).not.toContain(healthy.intent.attemptId);

    // Paging by id: walking pages of one visits every pending attempt exactly once,
    // including ones that never record an observation.
    const all = await gateway.pending(location, 1000);
    const walked: string[] = [];
    for (let page = await gateway.pending(location, 1); page.length > 0;) {
      walked.push(...page);
      page = await gateway.pending(location, 1, page.at(-1));
    }
    expect(walked).toEqual(all);
    expect([...all].sort()).toEqual(all);
    expect(new Set(walked).size).toBe(walked.length);

    const done = await fixture();
    const approved = simulator('pi_pending_done', done.intent.baseCents);
    const doneGateway = gatewayFor(approved);
    await doneGateway.start(location, done.intent, done.context);
    approved.tap('approve');
    expect(await doneGateway.advance(location, done.intent.attemptId)).toMatchObject({
      state: 'CAPTURED',
      readerReleased: true,
    });
    expect(await doneGateway.pending(location)).not.toContain(done.intent.attemptId);
  });
});
