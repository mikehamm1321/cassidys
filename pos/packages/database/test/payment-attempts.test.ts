import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { OutboxQueue } from '../src/outbox/queue';
import { PaymentOperationStore } from '../src/accounting/payment-operations';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('durable payment reservations', () => {
  let db: Db, url: string, menuId: string, attempts: PaymentAttemptStore, orders: OrderStore;
  const location = systemIdGen.next(),
    actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const binding = {
    provider: 'stripe',
    environment: 'TEST' as const,
    accountId: 'synthetic-account',
    terminalLocationId: 'synthetic-location',
    readerId: 'synthetic-reader',
  };
  const context = () => ({ actor, key: systemIdGen.next(), canCollect: true });
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_payment_attempts');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    attempts = new PaymentAttemptStore(db, clock, systemIdGen);
    orders = new OrderStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  async function fixture(baseCents = 6000) {
    const orderId = systemIdGen.next();
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-08',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.now().toISOString(),
      submittedAt: clock.now().toISOString(),
      createdBy: actor,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 10000,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 10000,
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
      binding,
    };
    return { snapshot, intent, context: context() };
  }
  it('reserves once across concurrent retries and reconnects, retaining original provider identity', async () => {
    const f = await fixture();
    const results = await Promise.all([
      attempts.reserve(location, f.intent, f.context),
      attempts.reserve(location, f.intent, f.context),
    ]);
    expect(results).toEqual([f.intent, f.intent]);
    const otherDb = createDb({ connectionString: url });
    try {
      expect(
        await new PaymentAttemptStore(otherDb, clock, systemIdGen).reserve(
          location,
          f.intent,
          f.context,
        ),
      ).toEqual(f.intent);
    } finally {
      await otherDb.destroy();
    }
    await expect(
      attempts.reserve(location, f.intent, { ...f.context, canCollect: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    for (const changed of [
      { ...f.intent, baseCents: 5000 },
      { ...f.intent, binding: { ...binding, provider: 'replacement' } },
    ])
      await expect(attempts.reserve(location, changed, f.context)).rejects.toMatchObject({
        kind: 'KEY_REUSED',
      });
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({
      intent: f.intent,
      state: 'RESERVED',
      version: 1,
      reference: null,
    });
    expect(
      await db
        .selectFrom('payment_attempt_events')
        .select('id')
        .where('attempt_id', '=', f.intent.attemptId)
        .execute(),
    ).toHaveLength(1);
  });
  it('persists exact operation identity and prevents replacement CREATE keys across reconnects', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const journal = new PaymentOperationStore(db, clock, systemIdGen);
    const input = {
      attemptId: f.intent.attemptId,
      kind: 'CREATE' as const,
      key: systemIdGen.next(),
      adapterVersion: 'stripe-v1',
    };
    const [saved, replay] = await Promise.all([
      journal.prepare(location, input),
      journal.prepare(location, input),
    ]);
    expect(replay).toEqual(saved);
    expect(saved.command).toMatchObject({
      intent: f.intent,
      locationId: location,
      reference: null,
      ...input,
    });
    await expect(
      journal.prepare(location, { ...input, adapterVersion: 'stripe-v2' }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      journal.prepare(location, { ...input, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ kind: 'OPERATION_EXISTS' });
    const connected = createDb({ connectionString: url });
    try {
      expect(
        await new PaymentOperationStore(connected, clock, systemIdGen).prepare(location, input),
      ).toEqual(saved);
    } finally {
      await connected.destroy();
    }
    await expect(
      sql`UPDATE payment_operations SET command='{}'::jsonb WHERE id=${saved.id}`.execute(db),
    ).rejects.toThrow(/immutable|append.only/i);
  });
  it('serializes send claims, retains the original deadline and accepts late replies after expiry', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const time = fakeClock('2026-11-09T00:00:00Z');
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const op = await journal.prepare(location, {
      attemptId: f.intent.attemptId,
      kind: 'CREATE',
      key: systemIdGen.next(),
      adapterVersion: 'stripe-v1',
    });
    const claims = await Promise.all([
      journal.claim(location, op.id),
      journal.claim(location, op.id),
    ]);
    expect(claims.map((c) => c.state).sort()).toEqual(['SEND', 'WAIT']);
    const first = claims.find((c) => c.state === 'SEND');
    if (first?.state !== 'SEND') throw new Error('Missing send');
    time.advanceSeconds(61);
    const retry = await journal.claim(location, op.id);
    expect(retry).toMatchObject({
      state: 'SEND',
      command: op.command,
      retryBefore: first.retryBefore,
    });
    time.advanceMinutes(23 * 60);
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'RECONCILE' });
    time.set('2026-11-09T01:00:00Z');
    // Observed expiry permanently blocks resending even if the wall clock is corrected.
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'RECONCILE' });
    const restartedDb = createDb({ connectionString: url });
    try {
      expect(
        await new PaymentOperationStore(restartedDb, time, systemIdGen).claim(location, op.id),
      ).toMatchObject({ state: 'RECONCILE' });
    } finally {
      await restartedDb.destroy();
    }
    await expect(
      sql`INSERT INTO payment_operation_sends(id,operation_id,ordinal,sent_at,lease_until,retry_before)
      VALUES(${systemIdGen.next()},${op.id},3,${time.now()},${new Date(time.nowMs() + 60_000)},${new Date(first.retryBefore)})`.execute(
        db,
      ),
    ).rejects.toThrow(/lease or retry window/);
    await expect(
      db.deleteFrom('payment_operation_blocks').where('operation_id', '=', op.id).execute(),
    ).rejects.toThrow(/immutable|append.only/i);
    const result = { kind: 'INTENT', reference: 'late-intent', state: 'PENDING', receivedCents: 0 };
    await journal.complete(location, op.id, first.sendId, result);
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'DONE', result });
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({ state: 'RESERVED' });
    if (retry.state !== 'SEND') throw new Error('Missing retry');
    await journal.complete(location, op.id, retry.sendId, {
      ...result,
      reference: 'contradictory-intent',
    });
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'RECONCILE' });
    expect(
      await db
        .selectFrom('payment_operation_responses')
        .selectAll()
        .where('operation_id', '=', op.id)
        .execute(),
    ).toHaveLength(2);
  });
  it('rejects backward clocks, unmatched response tokens and malformed money facts without losing uncertainty', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const time = fakeClock('2026-11-09T00:00:00Z');
    const journal = new PaymentOperationStore(db, time, systemIdGen);
    const op = await journal.prepare(location, {
      attemptId: f.intent.attemptId,
      kind: 'CREATE',
      key: systemIdGen.next(),
      adapterVersion: 'stripe-v1',
    });
    const first = await journal.claim(location, op.id);
    if (first.state !== 'SEND') throw new Error('Missing send');
    time.set('2026-11-08T23:59:00Z');
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'RECONCILE' });
    const result = {
      kind: 'INTENT',
      reference: 'result-ref',
      state: 'CAPTURED',
      receivedCents: f.intent.baseCents,
    };
    await expect(
      journal.complete(location, op.id, systemIdGen.next(), result),
    ).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    await expect(
      journal.complete(location, op.id, first.sendId, { ...result, receivedCents: 1 }),
    ).rejects.toMatchObject({ kind: 'RESPONSE_MISMATCH' });
    await expect(
      journal.complete(location, op.id, first.sendId, { ...result, rawCard: 'forbidden' }),
    ).rejects.toThrow();
    expect(await journal.get(systemIdGen.next(), op.id)).toBeNull();
    time.set('2026-11-09T00:01:01Z');
    expect(await journal.claim(location, op.id)).toMatchObject({ state: 'RECONCILE' });
  });
  it('keeps each provider operation distinct and reader acknowledgements cannot release reservations', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const journal = new PaymentOperationStore(db, clock, systemIdGen);
    const createInput = {
      attemptId: f.intent.attemptId,
      kind: 'CREATE',
      key: systemIdGen.next(),
      adapterVersion: 'stripe-v1',
    };
    const created = await journal.prepare(location, createInput);
    await expect(
      journal.prepare(location, { ...createInput, key: systemIdGen.next(), kind: 'PROCESS' }),
    ).rejects.toMatchObject({ kind: 'ATTEMPT_UNAVAILABLE' });
    await attempts.bindReference(location, f.intent.attemptId, binding, 'operation-intent');
    expect(await journal.prepare(location, createInput)).toEqual(created);
    for (const kind of ['PROCESS', 'CAPTURE', 'CANCEL_READER', 'CANCEL_INTENT']) {
      const input = { ...createInput, kind, key: systemIdGen.next() };
      const operation = await journal.prepare(location, input);
      const send = await journal.claim(location, operation.id);
      if (send.state !== 'SEND') throw new Error('Missing send');
      await expect(
        journal.prepare(location, { ...input, key: systemIdGen.next() }),
      ).rejects.toMatchObject({ kind: 'OPERATION_EXISTS' });
      const result = ['PROCESS', 'CANCEL_READER'].includes(kind)
        ? { kind: 'READER', reference: 'operation-intent', action: 'IDLE', failure: null }
        : { kind: 'INTENT', reference: 'operation-intent', state: 'CANCELLED', receivedCents: 0 };
      await expect(
        journal.complete(location, operation.id, send.sendId, {
          ...result,
          reference: 'wrong-intent',
        }),
      ).rejects.toMatchObject({ kind: 'RESPONSE_MISMATCH' });
      await journal.complete(location, operation.id, send.sendId, result);
      await journal.complete(location, operation.id, send.sendId, result);
      expect(await journal.claim(location, operation.id)).toMatchObject({ state: 'DONE', result });
      expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({ state: 'RESERVED' });
    }
    await attempts.releaseCancelled(location, f.intent.attemptId, {
      binding,
      reference: 'operation-intent',
      state: 'CANCELLED',
    });
    expect(await journal.prepare(location, createInput)).toEqual(created);
    expect(await journal.claim(location, created.id)).toMatchObject({ state: 'RECONCILE' });
  });
  it('enforces immutable scoped keys, append-only receipts and raw send/response guards', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const journal = new PaymentOperationStore(db, clock, systemIdGen);
    const input = {
      attemptId: f.intent.attemptId,
      kind: 'CREATE',
      key: systemIdGen.next(),
      adapterVersion: 'stripe-v1',
    };
    const operation = await journal.prepare(location, input);
    const other = await fixture();
    await attempts.reserve(location, other.intent, other.context);
    await expect(
      journal.prepare(location, { ...input, attemptId: other.intent.attemptId }),
    ).rejects.toThrow(/duplicate key/);
    const send = await journal.claim(location, operation.id);
    if (send.state !== 'SEND') throw new Error('Missing send');
    await expect(
      sql`INSERT INTO payment_operation_sends(id,operation_id,ordinal,sent_at,lease_until,retry_before)
      SELECT ${systemIdGen.next()},operation_id,2,sent_at,lease_until,retry_before FROM payment_operation_sends WHERE id=${send.sendId}`.execute(
        db,
      ),
    ).rejects.toThrow(/lease or retry window/);
    await expect(
      sql`INSERT INTO payment_operation_responses(send_id,operation_id,result,recorded_at)
      VALUES(${send.sendId},${operation.id},'{}'::jsonb,now())`.execute(db),
    ).rejects.toThrow(/does not match/);
    const result = {
      kind: 'INTENT',
      reference: 'immutable-result',
      state: 'PENDING',
      receivedCents: 0,
    };
    await journal.complete(location, operation.id, send.sendId, result);
    await expect(
      journal.complete(location, operation.id, send.sendId, { ...result, state: 'CANCELLED' }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    for (const table of [
      'payment_operations',
      'payment_operation_sends',
      'payment_operation_responses',
    ] as const) {
      await expect(db.deleteFrom(table).execute()).rejects.toThrow(/immutable|append.only/i);
    }
    await expect(
      sql`UPDATE payment_operation_responses SET result='{}'::jsonb WHERE send_id=${send.sendId}`.execute(
        db,
      ),
    ).rejects.toThrow(/immutable|append.only/i);
  });
  it('caps concurrent partial reservations at the authoritative unpaid amount', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      attempts.reserve(location, f.intent, f.context),
      attempts.reserve(location, { ...f.intent, attemptId: systemIdGen.next() }, context()),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { kind: 'AMOUNT_EXCEEDS_DUE' },
    });
    await expect(
      attempts.reserve(
        location,
        { ...f.intent, attemptId: systemIdGen.next(), baseCents: 4000 },
        context(),
      ),
    ).resolves.toMatchObject({ baseCents: 4000 });
    await expect(
      attempts.reserve(
        location,
        { ...f.intent, attemptId: systemIdGen.next(), baseCents: 1 },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDS_DUE' });
  });
  it('rejects stale/unavailable orders and rolls back its event and reservation if notification fails', async () => {
    const f = await fixture();
    await expect(
      attempts.reserve(location, { ...f.intent, expectedRevision: 2 }, f.context),
    ).rejects.toMatchObject({ kind: 'CONFLICT' });
    const spy = vi
      .spyOn(OutboxQueue, 'enqueue')
      .mockRejectedValueOnce(new Error('reservation outage'));
    try {
      await expect(attempts.reserve(location, f.intent, f.context)).rejects.toThrow(
        'reservation outage',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await attempts.get(location, f.intent.attemptId)).toBeNull();
    expect(
      await db
        .selectFrom('payment_attempt_events')
        .select('id')
        .where('attempt_id', '=', f.intent.attemptId)
        .execute(),
    ).toEqual([]);
    await attempts.reserve(location, f.intent, f.context);
    await expect(
      sql`UPDATE payment_attempts SET base_cents=1 WHERE id=${f.intent.attemptId}`.execute(db),
    ).rejects.toThrow(/immutable/i);
    await expect(
      sql`DELETE FROM payment_attempt_events WHERE attempt_id=${f.intent.attemptId}`.execute(db),
    ).rejects.toThrow();
  });
  it('blocks repricing and cancellation while reserved, including direct SQL changes', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    const cancelled = { ...f.snapshot, revision: 2, fulfillmentStatus: 'CANCELLED' as const };
    await expect(
      orders.revise(f.intent.orderId, 1, {
        snapshot: cancelled,
        events: [],
        actor,
        occurredAt: clock.now(),
      }),
    ).rejects.toThrow(/payment|reservation/i);
    await expect(
      sql`UPDATE orders SET total_cents=9000 WHERE id=${f.intent.orderId}`.execute(db),
    ).rejects.toThrow(/reservation/i);
    await expect(
      sql`UPDATE orders SET fulfillment_status='CANCELLED' WHERE id=${f.intent.orderId}`.execute(
        db,
      ),
    ).rejects.toThrow(/reservation/i);
  });
  it('rejects an event appended without its matching reservation transition', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    await expect(
      sql`INSERT INTO payment_attempt_events(id,location_id,attempt_id,version,event_key,type,payload,recorded_at)
      VALUES(${systemIdGen.next()},${location},${f.intent.attemptId},2,'forged','CANCELLED','{}'::jsonb,now())`.execute(
        db,
      ),
    ).rejects.toThrow(/matching append-only event/i);
  });
  it('rejects repeatable-read reservation writes rather than using a stale balance snapshot', async () => {
    const f = await fixture();
    const isolated = createDb({ connectionString: url, max: 1 });
    try {
      await sql`SET default_transaction_isolation TO 'repeatable read'`.execute(isolated);
      await expect(
        new PaymentAttemptStore(isolated, clock, systemIdGen).reserve(
          location,
          f.intent,
          f.context,
        ),
      ).rejects.toMatchObject({ kind: 'ISOLATION_REQUIRED' });
    } finally {
      await isolated.destroy();
    }
    expect(await attempts.get(location, f.intent.attemptId)).toBeNull();
  });
  it('validates intermediate events even when several transitions share one transaction', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`UPDATE payment_attempts SET provider_ref='history-reference',version=2,updated_at=now() WHERE id=${f.intent.attemptId}`.execute(
          trx,
        );
        await sql`INSERT INTO payment_attempt_events(id,location_id,attempt_id,version,event_key,type,payload,recorded_at)
        SELECT ${systemIdGen.next()},location_id,id,2,'REFERENCE_BOUND','REFERENCE_BOUND','{}'::jsonb,updated_at FROM payment_attempts WHERE id=${f.intent.attemptId}`.execute(
          trx,
        );
        await sql`UPDATE payment_attempts SET state='CANCELLED',version=3,updated_at=now() WHERE id=${f.intent.attemptId}`.execute(
          trx,
        );
        await sql`INSERT INTO payment_attempt_events(id,location_id,attempt_id,version,event_key,type,payload,recorded_at)
        SELECT ${systemIdGen.next()},location_id,id,3,'CANCELLED','CANCELLED',jsonb_build_object('state',state,'reference',provider_ref,'paymentId',payment_id),updated_at FROM payment_attempts WHERE id=${f.intent.attemptId}`.execute(
          trx,
        );
      }),
    ).rejects.toThrow(/matching append-only event/i);
  });
  it('rejects raw reservation and order writes under stale-snapshot isolation', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    await expect(
      db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`UPDATE payment_attempts SET provider_ref='stale-snapshot',version=2 WHERE id=${f.intent.attemptId}`.execute(
            trx,
          );
        }),
    ).rejects.toThrow(/read committed isolation/);
    await expect(
      db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`UPDATE orders SET total_cents=9000 WHERE id=${f.intent.orderId}`.execute(trx);
        }),
    ).rejects.toThrow(/read committed isolation/);
  });
  it('cannot bind a reservation to an already recorded unlinked capture', async () => {
    const f = await fixture(4000);
    await attempts.reserve(location, f.intent, f.context);
    await new ConfirmedCardStore(db, clock, systemIdGen).record(
      location,
      {
        status: 'CAPTURED',
        orderId: f.intent.orderId,
        expectedRevision: 1,
        providerScope: { provider: binding.provider, environment: binding.environment },
        providerAccountId: binding.accountId,
        providerRef: 'already-recorded',
        amountCents: 4000,
        tipCents: 0,
        capturedAt: clock.now().toISOString(),
      },
      { actor },
    );
    await expect(
      attempts.bindReference(location, f.intent.attemptId, binding, 'already-recorded'),
    ).rejects.toThrow(/must identify its reserved attempt/);
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({
      state: 'RESERVED',
      reference: null,
    });
  });
  it('does not strand a small bound reservation when its capture omits the attempt identity', async () => {
    const f = await fixture(4000);
    await attempts.reserve(location, f.intent, f.context);
    await attempts.bindReference(location, f.intent.attemptId, binding, 'small-capture');
    const cards = new ConfirmedCardStore(db, clock, systemIdGen);
    const fact = {
      status: 'CAPTURED' as const,
      orderId: f.intent.orderId,
      expectedRevision: 1,
      providerScope: { provider: binding.provider, environment: binding.environment },
      providerAccountId: binding.accountId,
      providerRef: 'small-capture',
      amountCents: 4000,
      tipCents: 0,
      capturedAt: clock.now().toISOString(),
    };
    await expect(cards.record(location, fact, { actor })).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    await expect(
      cards.record(location, { ...fact, attemptId: f.intent.attemptId }, { actor }),
    ).resolves.toMatchObject({ orderRevision: 2 });
  });
  it('binds one provider reference and releases only a matching verified cancellation', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    await attempts.bindReference(location, f.intent.attemptId, binding, 'synthetic-intent');
    await attempts.bindReference(location, f.intent.attemptId, binding, 'synthetic-intent');
    await expect(
      attempts.bindReference(location, f.intent.attemptId, binding, 'different'),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      attempts.releaseCancelled(location, f.intent.attemptId, {
        binding: { ...binding, accountId: 'wrong' },
        reference: 'synthetic-intent',
        state: 'CANCELLED',
      }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    const proof = { binding, reference: 'synthetic-intent', state: 'CANCELLED' as const };
    await attempts.releaseCancelled(location, f.intent.attemptId, proof);
    await attempts.releaseCancelled(location, f.intent.attemptId, proof);
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({
      state: 'CANCELLED',
      version: 3,
    });
    await expect(
      attempts.reserve(
        location,
        {
          ...f.intent,
          attemptId: systemIdGen.next(),
          baseCents: 10000,
          binding: { ...binding, provider: 'replacement' },
        },
        context(),
      ),
    ).resolves.toMatchObject({ baseCents: 10000 });
    expect(await attempts.reserve(location, f.intent, f.context)).toEqual(f.intent);
  });
  it('converts only its matching capture to a payment atomically; other captures cannot consume reserved cents', async () => {
    const f = await fixture();
    await attempts.reserve(location, f.intent, f.context);
    await attempts.bindReference(location, f.intent.attemptId, binding, 'synthetic-capture');
    const fact = {
      status: 'CAPTURED' as const,
      orderId: f.intent.orderId,
      expectedRevision: 1,
      providerScope: { provider: binding.provider, environment: binding.environment },
      providerAccountId: binding.accountId,
      providerRef: 'synthetic-capture',
      amountCents: 6000,
      tipCents: 0,
      capturedAt: clock.now().toISOString(),
    };
    const cards = new ConfirmedCardStore(db, clock, systemIdGen);
    await expect(cards.record(location, fact, { actor })).rejects.toMatchObject({
      kind: 'AMOUNT_EXCEEDS_DUE',
    });
    const linked = { ...fact, attemptId: f.intent.attemptId };
    await expect(
      cards.record(location, { ...linked, providerRef: 'wrong' }, { actor }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockRejectedValueOnce(new Error('capture outage'));
    try {
      await expect(cards.record(location, linked, { actor })).rejects.toThrow('capture outage');
    } finally {
      spy.mockRestore();
    }
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({ state: 'RESERVED' });
    const saved = await cards.record(location, linked, { actor });
    expect(await cards.record(location, linked, { actor })).toEqual(saved);
    expect(await attempts.get(location, f.intent.attemptId)).toMatchObject({
      state: 'CAPTURED',
      paymentId: saved.paymentId,
      version: 3,
    });
    await expect(
      attempts.reserve(
        location,
        { ...f.intent, attemptId: systemIdGen.next(), expectedRevision: 2, baseCents: 4000 },
        context(),
      ),
    ).resolves.toMatchObject({ baseCents: 4000 });
  });
});
