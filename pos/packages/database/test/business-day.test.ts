import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { BusinessDayStore } from '../src/reports/business-day';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { OutboxQueue } from '../src/outbox/queue';
import { RegisterStore } from '../src/register/drawer';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { CheckoutRecoveryStore } from '../src/accounting/checkout-recovery';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { CardRefundStore } from '../src/accounting/card-refunds';
import { CashStore } from '../src/accounting/cash';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { businessDayFixture } from './helpers/business-day-fixture';

type Fixture = Awaited<ReturnType<typeof businessDayFixture>>;

const base = testDatabaseBaseUrl();
function signal() {
  let resolve: () => void = () => {
    throw new Error('Signal not initialized');
  };
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const binding = {
  provider: 'stripe',
  environment: 'TEST' as const,
  accountId: 'synthetic-close-account',
  terminalLocationId: 'synthetic-location',
  readerId: 'synthetic-reader',
};
const intent = (orderId: string) => ({
  attemptId: systemIdGen.next(),
  orderId,
  expectedRevision: 1,
  baseCents: 1000,
  tipCents: 0,
  currency: 'usd' as const,
  captureMode: 'AUTOMATIC' as const,
  binding,
});
describe.skipIf(!base)('immutable business-day close', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_business_day'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('saves the reviewed totals and actor exactly once, survives restart and never mutates the close', async () => {
    const f = await businessDayFixture(db),
      order = await f.order(2189);
    const payment = await f.record(order);
    await f.complete(order.id);
    const view = await f.review(),
      request = { businessDate: view.report.businessDate, reviewToken: view.reviewToken };
    expect(view.readiness).toEqual({
      ready: true,
      openOrders: 0,
      pendingPayments: 0,
      pendingRefunds: 0,
      unsettledDrivers: 0,
    });
    const result = await f.store.close(f.locationId, request, f.context);
    expect(result).toMatchObject({
      businessDate: '2026-11-10',
      employeeId: f.actor.employeeId,
      employeeName: 'Synthetic manager',
      report: { totals: { tenders: { cash: { netCents: 2189 } } } },
    });
    f.clock.advanceMinutes(30);
    expect(
      await new BusinessDayStore(db, f.clock, systemIdGen).close(f.locationId, request, f.context),
    ).toEqual(result);
    expect((await f.review('2026-11-10')).report).toEqual(result.report);
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('location_id', '=', f.locationId)
        .where('action', '=', 'BUSINESS_DAY_CLOSED')
        .execute(),
    ).toHaveLength(1);
    await expect(
      sql`UPDATE business_days SET closed_at=closed_at+interval '1 second' WHERE id=${result.id}`.execute(
        db,
      ),
    ).rejects.toThrow();
    await expect(
      sql`DELETE FROM business_days WHERE id=${result.id}`.execute(db),
    ).rejects.toThrow();
    await expect(
      f.store.close(f.locationId, { ...request, reviewToken: 'b'.repeat(64) }, f.context),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    await expect(
      f.store.close(f.locationId, request, { ...f.context, canClose: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(
      f.store.close(f.locationId, request, { ...f.context, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ kind: 'ALREADY_CLOSED' });
    expect(payment.amountCents).toBe(2189);
  });
  it('requires current review, refuses due unfinished work, excludes drafts and future service, and rejects future dates', async () => {
    const f = await businessDayFixture(db),
      before = await f.review();
    await f.order(2000, 'ACCEPTED');
    await expect(
      f.store.close(
        f.locationId,
        { businessDate: before.report.businessDate, reviewToken: before.reviewToken },
        f.context,
      ),
    ).rejects.toMatchObject({ kind: 'STALE_REVIEW' });
    expect((await f.review()).readiness.openOrders).toBe(1);
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    await expect(f.review('2026-11-11')).rejects.toMatchObject({ kind: 'FUTURE_DAY' });
    const g = await businessDayFixture(db);
    await g.order(1000, 'DRAFT');
    await g.order(2000, 'ACCEPTED', '2026-11-13T20:00:00Z');
    expect((await g.review()).readiness.ready).toBe(true);
    expect((await g.close()).report.totals.sales.orders).toBe(1);
  });
  it('rolls a failed close back completely and retries on the same key', async () => {
    const f = await businessDayFixture(db);
    const original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation((trx, event) => {
      if (event.eventType === 'business-day.closed')
        throw new Error('Synthetic close outbox failure');
      return original(trx, event);
    });
    try {
      await expect(f.close()).rejects.toThrow('Synthetic close outbox failure');
    } finally {
      spy.mockRestore();
    }
    expect((await f.review()).close).toBeNull();
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('location_id', '=', f.locationId)
        .where('action', '=', 'BUSINESS_DAY_CLOSED')
        .execute(),
    ).toHaveLength(0);
    expect((await f.close()).businessDate).toBe('2026-11-10');
  });
  it('refuses order and payment writes into a closed day, but permits the next day and preserves the saved report', async () => {
    const f = await businessDayFixture(db);
    const future = await f.order(2189, 'ACCEPTED', '2026-11-13T20:00:00Z');
    const paid = await f.record(future);
    const closed = await f.close();
    await expect(f.order()).rejects.toMatchObject({ code: 'PBD01' });
    await expect(f.complete(future.id)).rejects.toMatchObject({ code: 'PBD01' });
    f.clock.set('2026-11-13T20:00:00Z');
    const completed = await f.complete(future.id);
    await new TenderCorrectionStore(db, f.clock, systemIdGen).correct(
      f.locationId,
      {
        paymentId: paid.paymentId,
        orderId: completed.id,
        expectedRevision: completed.revision,
        tender: 'CREDIT',
        reason: 'Synthetic later-day receipt correction',
      },
      { actor: f.actor, key: systemIdGen.next(), canCorrect: true },
    );
    expect((await f.review('2026-11-10')).report).toEqual(closed.report);
    const later = await f.review('2026-11-13');
    expect(later.report.totals.tenders.cash.netCents).toBe(-2189);
    expect(later.report.totals.tenders.credit.netCents).toBe(2189);
  });
  it('rolls back and releases the gate when a FK parent is busy, then closes on the same command', async () => {
    const f = await businessDayFixture(db),
      held = signal(),
      release = signal();
    const holder = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', f.locationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      await expect(f.close()).rejects.toMatchObject({ kind: 'BUSY' });
    } finally {
      release.resolve();
      await holder;
    }
    expect((await f.review()).close).toBeNull();
    expect((await f.close()).businessDate).toBe('2026-11-10');
  });
  it('two competing close keys save one immutable report and one audit', async () => {
    const f = await businessDayFixture(db),
      view = await f.review();
    const request = { businessDate: view.report.businessDate, reviewToken: view.reviewToken };
    const results = await Promise.allSettled([
      f.store.close(f.locationId, request, f.context),
      f.store.close(f.locationId, request, { ...f.context, key: systemIdGen.next() }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { kind: 'ALREADY_CLOSED' },
    });
    expect(
      await db
        .selectFrom('business_days')
        .select('id')
        .where('location_id', '=', f.locationId)
        .execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('location_id', '=', f.locationId)
        .where('action', '=', 'BUSINESS_DAY_CLOSED')
        .execute(),
    ).toHaveLength(1);
  });
  it('a close that wins the gate refuses a concurrent payment in its closed day and rolls the payment back', async () => {
    const f = await businessDayFixture(db),
      future = await f.order(2189, 'ACCEPTED', '2026-11-13T20:00:00Z');
    const held = signal(),
      release = signal(),
      original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, event) => {
      await original(trx, event);
      if (event.eventType === 'business-day.closed') {
        held.resolve();
        await release.promise;
      }
    });
    const closing = f.close();
    await held.promise;
    const writing = f.record(future).then(
      () => ({ ok: true, error: undefined }),
      (error: unknown) => ({ ok: false, error }),
    );
    try {
      await vi.waitFor(async () => {
        const waits = await sql<{ n: string }>`SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'`.execute(db);
        expect(Number(waits.rows[0]?.n)).toBeGreaterThan(0);
      });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    const closed = await closing,
      result = await writing;
    expect(result).toMatchObject({ ok: false, error: { code: 'PBD01' } });
    expect(closed.report.totals.tenders.cash.netCents).toBe(0);
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', future.id).execute(),
    ).toHaveLength(0);
    expect((await f.orders.get(future.id))?.paymentStatus).toBe('UNPAID');
  });
  it('samples the close clock after a preceding writer commits, so the stale review cannot omit that receipt', async () => {
    const f = await businessDayFixture(db),
      future = await f.order(2189, 'ACCEPTED', '2026-11-13T20:00:00Z');
    const view = await f.review(),
      held = signal(),
      release = signal();
    const original = RegisterStore.hold.bind(RegisterStore);
    const spy = vi.spyOn(RegisterStore, 'hold').mockImplementation(async (trx, location, actor) => {
      // Hold the shared gate before this transaction dates its new receipt. It models
      // a writer that already passed a deferred guard and still has work before commit.
      await sql`SELECT pg_advisory_xact_lock_shared(business_day_gate(${f.locationId}::uuid))`.execute(
        trx,
      );
      held.resolve();
      await release.promise;
      return original(trx, location, actor);
    });
    const writing = f.record(future);
    await held.promise;
    // The writer's snapshot clock is newer than the review; a close that samples before
    // waiting would incorrectly keep the old total. Release only after it is waiting.
    const closing = f.store
      .close(
        f.locationId,
        { businessDate: view.report.businessDate, reviewToken: view.reviewToken },
        f.context,
      )
      .then(
        () => ({ ok: true, error: undefined }),
        (error: unknown) => ({ ok: false, error }),
      );
    try {
      await vi.waitFor(async () => {
        const waits = await sql<{ n: string }>`SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event='advisory'`.execute(db);
        expect(Number(waits.rows[0]?.n)).toBeGreaterThan(0);
      });
      f.clock.advanceMinutes(1);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    await writing;
    expect(await closing).toMatchObject({ ok: false, error: { kind: 'STALE_REVIEW' } });
    const closed = await f.close();
    expect(closed.report.totals.tenders.cash.netCents).toBe(2189);
    expect(closed.closedAt).toBe(f.clock.nowIso());
  });
  it('an order-only writer waits at its deferred advisory guard and then sees the committed close', async () => {
    const f = await businessDayFixture(db),
      held = signal(),
      release = signal(),
      original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, event) => {
      await original(trx, event);
      if (event.eventType === 'business-day.closed') {
        held.resolve();
        await release.promise;
      }
    });
    const closing = f.close();
    await held.promise;
    const writing = f.order(1000, 'DRAFT').then(
      () => ({ ok: true, error: undefined }),
      (error: unknown) => ({ ok: false, error }),
    );
    try {
      await vi.waitFor(async () => {
        const waits = await sql<{
          n: string;
        }>`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`.execute(
          db,
        );
        expect(Number(waits.rows[0]?.n)).toBeGreaterThan(0);
      });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    await closing;
    expect(await writing).toMatchObject({ ok: false, error: { code: 'PBD01' } });
    expect(
      await db.selectFrom('orders').select('id').where('location_id', '=', f.locationId).execute(),
    ).toHaveLength(0);
  });
  it('forces fresh close reads even if a connection defaults to repeatable read', async () => {
    const f = await businessDayFixture(db);
    await db.connection().execute(async (connection) => {
      await sql`SET default_transaction_isolation='repeatable read'`.execute(connection);
      try {
        const view = await f.review();
        const closed = await new BusinessDayStore(connection, f.clock, systemIdGen).close(
          f.locationId,
          { businessDate: view.report.businessDate, reviewToken: view.reviewToken },
          f.context,
        );
        expect(closed.report.totals.sales.orders).toBe(0);
      } finally {
        await sql`RESET default_transaction_isolation`.execute(connection);
      }
    });
  });
  it('counts pending payment operations, then refuses a new reservation on a closed day before provider dispatch', async () => {
    const f = await businessDayFixture(db),
      future = await f.order(1000, 'ACCEPTED', '2026-11-13T20:00:00Z');
    const attempts = new PaymentAttemptStore(db, f.clock, systemIdGen),
      request = intent(future.id);
    const context = { actor: f.actor, key: systemIdGen.next(), canCollect: true };
    await attempts.reserve(f.locationId, request, context);
    expect((await f.review()).readiness.pendingPayments).toBe(1);
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    await new CheckoutRecoveryStore(db, f.clock, systemIdGen).requestCancel(
      f.locationId,
      request.attemptId,
      context,
    );
    await attempts.releaseUnpresented(f.locationId, request.attemptId);
    await f.close();
    await expect(
      attempts.reserve(f.locationId, intent(future.id), { ...context, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ code: 'PBD01' });
    expect(
      await db
        .selectFrom('payment_attempts')
        .select('id')
        .where('location_id', '=', f.locationId)
        .where('state', '=', 'RESERVED')
        .execute(),
    ).toHaveLength(0);
  });
  it('blocks close for pending refunds, and blocks a new refund intent after close', async () => {
    async function refundable() {
      const f = await businessDayFixture(db),
        order = await f.order();
      const attempts = new PaymentAttemptStore(db, f.clock, systemIdGen),
        request = intent(order.id),
        reference = `synthetic-${systemIdGen.next()}`;
      await attempts.reserve(f.locationId, request, {
        actor: f.actor,
        key: systemIdGen.next(),
        canCollect: true,
      });
      await attempts.bindReference(f.locationId, request.attemptId, binding, reference);
      const payment = await new ConfirmedCardStore(db, f.clock, systemIdGen).record(
        f.locationId,
        {
          status: 'CAPTURED',
          orderId: order.id,
          expectedRevision: 1,
          attemptId: request.attemptId,
          providerAccountId: binding.accountId,
          providerRef: reference,
          providerScope: { provider: 'stripe', environment: 'TEST' },
          amountCents: 1000,
          tipCents: 0,
          capturedAt: f.clock.nowIso(),
        },
        { actor: f.actor },
      );
      await f.complete(order.id);
      return { ...f, payment, refunds: new CardRefundStore(db, f.clock, systemIdGen) };
    }
    const f = await refundable();
    const ask = (paymentId: string) => ({
      refundId: systemIdGen.next(),
      paymentId,
      amountCents: 100,
      reason: 'CUSTOMER_COMPLAINT' as const,
    });
    await f.refunds.request(
      f.locationId,
      ask(f.payment.paymentId),
      { actor: f.actor, key: systemIdGen.next() },
      () => 'synthetic-v1',
    );
    expect((await f.review()).readiness.pendingRefunds).toBe(1);
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    const g = await refundable();
    await g.close();
    await expect(
      g.refunds.request(
        g.locationId,
        ask(g.payment.paymentId),
        { actor: g.actor, key: systemIdGen.next() },
        () => 'synthetic-v1',
      ),
    ).rejects.toMatchObject({ code: 'PBD01' });
    expect(
      await db
        .selectFrom('card_refunds')
        .select('id')
        .where('location_id', '=', g.locationId)
        .execute(),
    ).toHaveLength(0);
  });
  // A4-01: cancelling a paid order does not undo its Cash/Credit. Closing "ready" with that
  // money still recorded leaves the drawer short against the report and nobody told.
  const cancel = async (f: Fixture, id: string, reason = 'Customer left') => {
    const current = await f.orders.get(id);
    if (!current) throw new Error('Missing fixture');
    return f.orders.revise(id, current.revision, {
      snapshot: { ...current, fulfillmentStatus: 'CANCELLED', revision: current.revision + 1 },
      actor: f.actor,
      occurredAt: f.clock.now(),
      events: [{ type: 'OrderCancelled', reason }],
    });
  };
  const holds = (n: number | null, amount: string) =>
    `${n === null ? 'A cancelled order' : `Cancelled order #${String(n)}`} still holds ${amount}. If the money went back to the customer, record it: Orders, the order, Payments, Undo or Refund. If the shop kept it, mark it kept below.`;
  // Q-84 (owner, 2026-11-22) reverses the earlier "listed, does not block": this test used to
  // expect ready: true with the order listed. Now it blocks until undone or marked kept.
  it('blocks close while a cancelled order still holds recorded money, until it is undone', async () => {
    const f = await businessDayFixture(db),
      order = await f.order(2189);
    const payment = await f.record(order);
    const cancelled = await cancel(f, order.id);
    // A cancelled order whose money was never recorded blocks nothing.
    const unpaid = await f.order(500);
    await cancel(f, unpaid.id, 'Duplicate');
    const view = await f.review();
    expect(view.readiness).toEqual({
      ready: false,
      openOrders: 0,
      pendingPayments: 0,
      pendingRefunds: 0,
      unsettledDrivers: 0,
      cancelledWithPayments: [
        {
          orderId: order.id,
          displayNumber: cancelled.displayNumber,
          heldCents: 2189,
          businessDate: '2026-11-10',
          blocks: true,
          dayClosed: false,
        },
      ],
    });
    await expect(f.close()).rejects.toMatchObject({
      kind: 'NOT_READY',
      message: holds(cancelled.displayNumber, '$21.89'),
    });
    // The next day still sees it and is blocked too: its own day was never closed.
    f.clock.advanceMinutes(24 * 60);
    expect((await f.review()).readiness).toMatchObject({
      ready: false,
      cancelledWithPayments: [{ orderId: order.id, blocks: true }],
    });
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    const nextDay = f.clock.now();
    f.clock.advanceMinutes(7 * 24 * 60);
    expect((await f.review()).readiness.cancelledWithPayments).toBeUndefined();
    f.clock.set(nextDay);
    await f.tenders.undo(
      f.locationId,
      {
        paymentId: payment.paymentId,
        orderId: order.id,
        expectedRevision: cancelled.revision,
        reason: 'WRONG_BUTTON',
      },
      { actor: f.actor, key: systemIdGen.next(), canRecord: true, canRefund: true },
    );
    const after = await f.review('2026-11-10');
    expect(after.readiness).toEqual({
      ready: true,
      openOrders: 0,
      pendingPayments: 0,
      pendingRefunds: 0,
      unsettledDrivers: 0,
    });
    expect((await f.close('2026-11-10')).businessDate).toBe('2026-11-10');
  });
  it('a manager marks the exact amount kept: audited once, changes the review, and the saved close lists it', async () => {
    const f = await businessDayFixture(db),
      order = await f.order(2189);
    await f.record(order);
    const cancelled = await cancel(f, order.id, 'No-show');
    const keep = (body: unknown, canKeep = true, id = order.id) =>
      f.store.keepHeldMoney(f.locationId, id, body, { actor: f.actor, canKeep });
    const before = await f.review();
    expect(before.readiness.ready).toBe(false);
    await expect(keep({ heldCents: 2189, reason: 'No-show charged' }, false)).rejects.toMatchObject(
      { kind: 'FORBIDDEN' },
    );
    await expect(keep({ heldCents: 2000, reason: 'No-show charged' })).rejects.toMatchObject({
      kind: 'STALE_REVIEW',
    });
    await expect(keep({ heldCents: 2189, reason: '   ' })).rejects.toThrow();
    await expect(keep({ heldCents: 2189 })).rejects.toThrow();
    await expect(
      keep({ heldCents: 2189, reason: 'x' }, true, systemIdGen.next()),
    ).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    const live = await f.order(1500);
    await f.record(live);
    await expect(keep({ heldCents: 1500, reason: 'x' }, true, live.id)).rejects.toMatchObject({
      kind: 'NOTHING_HELD',
    });
    await f.complete(live.id);
    // Only the dedicated action for this exact amount counts: not another action naming the
    // order, nor a kept mark for a different amount.
    for (const [action, heldCents] of [
      ['MANAGER_OVERRIDE', 2189],
      ['HELD_MONEY_KEPT', 100],
    ] as const)
      await db
        .insertInto('audit_logs')
        .values({
          id: systemIdGen.next(),
          location_id: f.locationId,
          occurred_at: f.clock.now(),
          actor_employee_id: f.actor.employeeId,
          device_id: f.actor.deviceId,
          action,
          target_type: 'order',
          target_id: order.id,
          reason: 'Synthetic look-alike',
          details: JSON.stringify({ heldCents }),
          request_id: null,
        })
        .execute();
    expect((await f.review()).readiness.ready).toBe(false);
    f.clock.advanceMinutes(5);
    const kept = await keep({ heldCents: 2189, reason: '  No-show charged  ' });
    expect(kept).toEqual({
      orderId: order.id,
      displayNumber: cancelled.displayNumber,
      businessDate: '2026-11-10',
      heldCents: 2189,
      reason: 'No-show charged',
      employeeId: f.actor.employeeId,
      employeeName: 'Synthetic manager',
      keptAt: '2026-11-10T20:05:00.000Z',
    });
    f.clock.advanceMinutes(1);
    expect(await keep({ heldCents: 2189, reason: 'Another reason' })).toEqual(kept);
    const audits = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason', 'details', 'target_id', 'device_id'])
      .where('location_id', '=', f.locationId)
      .where('action', '=', 'HELD_MONEY_KEPT')
      .where(sql<boolean>`details->>'heldCents' = '2189'`)
      .execute();
    expect(audits).toEqual([
      {
        actor_employee_id: f.actor.employeeId,
        device_id: f.actor.deviceId,
        reason: 'No-show charged',
        target_id: order.id,
        details: {
          heldCents: 2189,
          displayNumber: cancelled.displayNumber,
          businessDate: '2026-11-10',
        },
      },
    ]);
    const after = await f.review();
    expect(after.reviewToken).not.toBe(before.reviewToken);
    expect(after.readiness).toEqual({
      ready: true,
      openOrders: 0,
      pendingPayments: 0,
      pendingRefunds: 0,
      unsettledDrivers: 0,
      cancelledWithPayments: [
        {
          orderId: order.id,
          displayNumber: cancelled.displayNumber,
          heldCents: 2189,
          businessDate: '2026-11-10',
          blocks: false,
          dayClosed: false,
          kept: {
            employeeId: f.actor.employeeId,
            employeeName: 'Synthetic manager',
            keptAt: kept.keptAt,
            reason: 'No-show charged',
          },
        },
      ],
    });
    // A review taken before the mark cannot close: the token covers it.
    await expect(
      f.store.close(
        f.locationId,
        { businessDate: '2026-11-10', reviewToken: before.reviewToken },
        f.context,
      ),
    ).rejects.toMatchObject({ kind: 'STALE_REVIEW' });
    const result = await f.close();
    expect(result.keptMoney).toEqual([kept]);
    expect((await f.review('2026-11-10')).close?.keptMoney).toEqual([kept]);
    // Replay of the same command after a restart reads the same frozen record.
    const replay = await new BusinessDayStore(db, f.clock, systemIdGen).close(
      f.locationId,
      { businessDate: '2026-11-10', reviewToken: after.reviewToken },
      f.context,
    );
    expect(replay).toEqual(result);
    // Undoing or refunding is the only way back; there is no "unkeep".
    expect('unkeepHeldMoney' in f.store).toBe(false);
  });
  it('an order its own closed day already covered is listed, not blocking; one cancelled after that close blocks', async () => {
    const f = await businessDayFixture(db),
      a = await f.order(2189);
    const first = await f.tenders.record(
      f.locationId,
      {
        orderId: a.id,
        expectedRevision: a.revision,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 2189,
        tenderedCents: 1000,
      },
      { actor: f.actor, key: systemIdGen.next(), canRecord: true },
    );
    await f.tenders.record(
      f.locationId,
      {
        orderId: a.id,
        expectedRevision: first.orderRevision,
        tender: 'CREDIT',
        amountCents: 1189,
        dueCents: 1189,
      },
      { actor: f.actor, key: systemIdGen.next(), canRecord: true },
    );
    const cancelledA = await cancel(f, a.id);
    await f.store.keepHeldMoney(
      f.locationId,
      a.id,
      { heldCents: 2189, reason: 'Deposit kept' },
      { actor: f.actor, canKeep: true },
    );
    // Paid today for a later day: not due, so it does not hold up today's close.
    const b = await f.order(1500, 'ACCEPTED', '2026-11-13T20:00:00Z');
    await f.record(b);
    expect((await f.close()).keptMoney).toHaveLength(1);
    f.clock.set('2026-11-11T20:00:00Z');
    // Part returned today: the 11.89 left was never marked kept, but its day closed with it.
    await f.tenders.undo(
      f.locationId,
      {
        paymentId: first.paymentId,
        orderId: a.id,
        expectedRevision: cancelledA.revision,
        reason: 'WRONG_BUTTON',
      },
      { actor: f.actor, key: systemIdGen.next(), canRecord: true, canRefund: true },
    );
    const cancelledB = await cancel(f, b.id);
    const view = await f.review();
    const closeToday = async () => {
      const current = await f.review();
      return f.store.close(
        f.locationId,
        { businessDate: current.report.businessDate, reviewToken: current.reviewToken },
        { ...f.context, key: systemIdGen.next() },
      );
    };
    expect(view.readiness).toMatchObject({
      ready: false,
      cancelledWithPayments: [
        {
          orderId: a.id,
          heldCents: 1189,
          businessDate: '2026-11-10',
          blocks: false,
          dayClosed: true,
        },
        {
          orderId: b.id,
          heldCents: 1500,
          businessDate: '2026-11-10',
          blocks: true,
          dayClosed: false,
        },
      ],
    });
    expect(view.readiness.cancelledWithPayments?.[0]?.kept).toBeUndefined();
    await expect(closeToday()).rejects.toMatchObject({
      kind: 'NOT_READY',
      message: holds(cancelledB.displayNumber, '$15.00'),
    });
    await f.store.keepHeldMoney(
      f.locationId,
      b.id,
      { heldCents: 1500, reason: 'Late cancel fee' },
      { actor: f.actor, canKeep: true },
    );
    const closed = await closeToday();
    // Only what this close settled: the earlier day's order is not listed twice.
    expect(closed.keptMoney?.map((k) => k.orderId)).toEqual([b.id]);
  });
  it('names the unfinished work and the held order together', async () => {
    const f = await businessDayFixture(db),
      order = await f.order(1000);
    await f.record(order);
    const cancelled = await cancel(f, order.id);
    await f.order(2000, 'ACCEPTED');
    await expect(f.close()).rejects.toMatchObject({
      kind: 'NOT_READY',
      message: `Resolve the unfinished work before closing this day. ${holds(cancelled.displayNumber, '$10.00')}`,
    });
  });
  it('requires funded driver shifts to settle without inventing a counted register or opening float', async () => {
    const f = await businessDayFixture(db),
      employeeId = systemIdGen.next(),
      shiftId = systemIdGen.next(),
      drawerId = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: f.locationId,
        display_name: 'Synthetic driver',
        role_id: 'DRIVER',
        active: true,
        pin_hash: 'fixture',
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: f.clock.now(),
        updated_at: f.clock.now(),
      })
      .execute();
    await new DriverShiftStore(db, f.clock, systemIdGen).execute(
      f.locationId,
      { type: 'OPEN', shiftId, employeeId, bankCents: 2000 },
      { actor: f.actor, key: systemIdGen.next(), canManage: true },
    );
    expect((await f.review()).readiness.unsettledDrivers).toBe(0);
    const cash = new CashStore(db, f.clock, systemIdGen),
      context = () => ({ actor: f.actor, key: systemIdGen.next(), canManage: true });
    // Synthetic existing driver drawer fixture; this is not a counter float policy.
    await cash.execute(
      f.locationId,
      { type: 'CREATE_DRAWER', drawerId, name: 'Synthetic driver bank', openingCents: 10000 },
      context(),
    );
    await cash.execute(
      f.locationId,
      {
        type: 'ISSUE_BANK',
        shiftId,
        drawerId,
        expectedVersion: 0,
        amountCents: 2000,
        reason: 'Synthetic bank',
      },
      context(),
    );
    expect((await f.review()).readiness.unsettledDrivers).toBe(1);
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    await cash.execute(
      f.locationId,
      {
        type: 'HAND_IN',
        shiftId,
        drawerId,
        expectedVersion: 1,
        amountCents: 2000,
        reason: 'Synthetic hand-in',
      },
      context(),
    );
    await cash.execute(
      f.locationId,
      {
        type: 'SETTLE',
        shiftId,
        expectedVersion: 2,
        expectedBalanceCents: 0,
        receiptsReceived: true,
        allCashReceived: true,
      },
      context(),
    );
    expect((await f.review()).readiness.unsettledDrivers).toBe(0);
    await expect(f.close()).resolves.toMatchObject({ businessDate: '2026-11-10' });
  });
  it('locks new No sale facts but allows a saved request replay, and rejects stale-snapshot write isolation', async () => {
    const f = await businessDayFixture(db),
      printerId = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: f.locationId,
        name: 'Synthetic no hardware',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        queue_name: null,
        enabled: true,
      })
      .execute();
    const register = new RegisterStore(db, f.clock, systemIdGen);
    await register.setDrawer(f.locationId, { printerId }, f.actor);
    const context = { actor: f.actor, key: systemIdGen.next(), canNoSale: true };
    const opened = await register.noSale(f.locationId, {}, context);
    const closed = await f.close();
    expect(closed.report.noSaleCount).toBe(1);
    expect(await register.noSale(f.locationId, {}, context)).toEqual(opened);
    await expect(
      register.noSale(f.locationId, {}, { ...context, key: systemIdGen.next() }),
    ).rejects.toMatchObject({ code: 'PBD01' });
    await expect(
      db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute((trx) =>
          sql`SELECT assert_business_day_open(${f.locationId}::uuid,${f.clock.now()}::timestamptz)`.execute(
            trx,
          ),
        ),
    ).rejects.toMatchObject({ code: 'PBD02' });
  });
  it('freezes actual local cutoff windows over DST and allows the next business date after rollover', async () => {
    const f = await businessDayFixture(db, '2026-11-01T11:59:59Z');
    const closed = await f.close('2026-10-31');
    expect(closed.report.periodStart).toBe('2026-10-31T11:00:00.000Z');
    expect(closed.report.periodEnd).toBe('2026-11-01T12:00:00.000Z');
    await expect(f.order()).rejects.toMatchObject({ code: 'PBD01' });
    f.clock.advanceSeconds(1);
    expect((await f.review()).report.businessDate).toBe('2026-11-01');
    await expect(f.order(1000, 'DRAFT')).resolves.toMatchObject({ businessDate: '2026-11-01' });
    expect((await f.review('2026-10-31')).report).toEqual(closed.report);
    const springView = await f.review('2026-03-07');
    const spring = await f.store.close(
      f.locationId,
      { businessDate: '2026-03-07', reviewToken: springView.reviewToken },
      { ...f.context, key: systemIdGen.next() },
    );
    expect(spring.report.periodStart).toBe('2026-03-07T12:00:00.000Z');
    expect(spring.report.periodEnd).toBe('2026-03-08T11:00:00.000Z');
  });
  it('prevents a new or reassigned booking from disappearing into a closed prior sales date', async () => {
    const f = await businessDayFixture(db);
    const earlier = await f.order(1000, 'ACCEPTED', '2026-11-13T20:00:00Z');
    await f.close();
    f.clock.advanceMinutes(24 * 60);
    await expect(
      db
        .updateTable('orders')
        .set({ business_date: '2026-11-11', updated_at: f.clock.now() })
        .where('id', '=', earlier.id)
        .execute(),
    ).rejects.toThrow(/business date/i);
    const order = await f.order(1000, 'DRAFT');
    await expect(
      db
        .updateTable('orders')
        .set({ business_date: '2026-11-10' })
        .where('id', '=', order.id)
        .execute(),
    ).rejects.toThrow(/business date/i);
    await expect(
      f.orders.create({
        snapshot: { ...order, id: systemIdGen.next(), businessDate: '2026-11-10' },
        actor: f.actor,
        occurredAt: f.clock.now(),
        events: [
          {
            type: 'OrderDrafted',
            channel: order.channel,
            fulfillment: order.fulfillment,
            cart: order.cart,
          },
        ],
      }),
    ).rejects.toThrow(/business date/i);
    await expect(
      f.orders.revise(order.id, order.revision, {
        snapshot: { ...order, businessDate: '2026-11-10', revision: order.revision + 1 },
        actor: f.actor,
        occurredAt: f.clock.now(),
        events: [{ type: 'FulfillmentSet', fulfillment: order.fulfillment }],
      }),
    ).rejects.toThrow(/business date/i);
  });
  it('refuses assigning a draft sales date after that day has closed, even through direct SQL', async () => {
    const f = await businessDayFixture(db),
      template = await f.order(1000, 'DRAFT');
    const draft = { ...template, id: systemIdGen.next(), businessDate: null };
    await f.orders.create({
      snapshot: draft,
      actor: f.actor,
      occurredAt: f.clock.now(),
      events: [
        {
          type: 'OrderDrafted',
          channel: draft.channel,
          fulfillment: draft.fulfillment,
          cart: draft.cart,
        },
      ],
    });
    await f.close();
    await expect(
      db
        .updateTable('orders')
        .set({ business_date: '2026-11-10' })
        .where('id', '=', draft.id)
        .execute(),
    ).rejects.toMatchObject({ code: 'PBD01' });
  });
  it.each([
    'no gate',
    'malformed report',
    'wrong window',
    'missing audit',
    'missing outbox',
    'stale isolation',
    'non ISO timestamp',
  ] as const)('refuses an invalid final close: %s', async (flaw) => {
    const f = await businessDayFixture(db),
      view = await f.review(),
      id = systemIdGen.next();
    const write = db
      .transaction()
      .setIsolationLevel(flaw === 'stale isolation' ? 'repeatable read' : 'read committed')
      .execute(async (trx) => {
        if (flaw !== 'no gate')
          await sql`SELECT pg_advisory_xact_lock(business_day_gate(${f.locationId}::uuid))`.execute(
            trx,
          );
        const report =
          flaw === 'malformed report'
            ? {
                ...view.report,
                totals: {},
              }
            : flaw === 'wrong window'
              ? { ...view.report, periodStart: '2026-11-09T12:00:00.000Z' }
              : flaw === 'non ISO timestamp'
                ? { ...view.report, generatedAt: '2026-11-10 20:00:00+00' }
                : view.report;
        await trx
          .insertInto('business_days')
          .values({
            id,
            location_id: f.locationId,
            business_date: view.report.businessDate,
            closed_at: f.clock.now(),
            actor_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            employee_name: 'Synthetic manager',
            command_key: systemIdGen.next(),
            command_hash: 'a'.repeat(64),
            report: JSON.stringify(report),
          })
          .execute();
        if (flaw !== 'missing audit')
          await trx
            .insertInto('audit_logs')
            .values({
              id: systemIdGen.next(),
              location_id: f.locationId,
              occurred_at: f.clock.now(),
              actor_employee_id: f.actor.employeeId,
              device_id: f.actor.deviceId,
              action: 'BUSINESS_DAY_CLOSED',
              target_type: 'business_day',
              target_id: id,
              reason: null,
              details: '{}',
              request_id: null,
            })
            .execute();
        if (flaw !== 'missing outbox')
          await OutboxQueue.enqueue(trx, {
            id: systemIdGen.next(),
            locationId: f.locationId,
            topic: `money.${f.locationId}`,
            eventType: 'business-day.closed',
            payload: { closeId: id, businessDate: view.report.businessDate },
            availableAt: f.clock.now(),
          });
      });
    await expect(write).rejects.toThrow(/business.day|close/i);
    expect((await f.review()).close).toBeNull();
  });
  it('retains an exclusive transaction gate after early validation and session unlock', async () => {
    const f = await businessDayFixture(db),
      view = await f.review(),
      id = systemIdGen.next();
    await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_lock(business_day_gate(${f.locationId}::uuid))`.execute(trx);
      try {
        await trx
          .insertInto('business_days')
          .values({
            id,
            location_id: f.locationId,
            business_date: view.report.businessDate,
            closed_at: f.clock.now(),
            actor_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            employee_name: 'Synthetic manager',
            command_key: systemIdGen.next(),
            command_hash: 'a'.repeat(64),
            report: JSON.stringify(view.report),
          })
          .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: systemIdGen.next(),
            location_id: f.locationId,
            occurred_at: f.clock.now(),
            actor_employee_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            action: 'BUSINESS_DAY_CLOSED',
            target_type: 'business_day',
            target_id: id,
            reason: null,
            details: '{}',
            request_id: null,
          })
          .execute();
        await OutboxQueue.enqueue(trx, {
          id: systemIdGen.next(),
          locationId: f.locationId,
          topic: `money.${f.locationId}`,
          eventType: 'business-day.closed',
          payload: { closeId: id, businessDate: view.report.businessDate },
          availableAt: f.clock.now(),
        });
        await sql`SET CONSTRAINTS business_day_close_guard IMMEDIATE`.execute(trx);
      } finally {
        await sql`SELECT pg_advisory_unlock(business_day_gate(${f.locationId}::uuid))`.execute(trx);
      }
      const acquired = await db.transaction().execute((other) =>
        sql<{
          held: boolean;
        }>`SELECT pg_try_advisory_xact_lock_shared(business_day_gate(${f.locationId}::uuid)) AS held`.execute(
          other,
        ),
      );
      expect(acquired.rows[0]?.held).toBe(false);
    });
    expect((await f.review()).close?.id).toBe(id);
  });
});
