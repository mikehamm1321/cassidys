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
