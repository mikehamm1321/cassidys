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
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { CashStore } from '../src/accounting/cash';
import { LedgerStore } from '../src/accounting/ledger';
import { OutboxQueue } from '../src/outbox/queue';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { VerifiedCardInboxStore } from '../src/accounting/card-inbox';
import { DailyCloseStore } from '../src/reports/daily-close';
import { clockInDriver, issueDriverBank } from './helpers/ready-driver';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('authoritative driver cash collection', () => {
  let db: Db,
    url: string,
    menuId: string,
    cash: CashStore,
    orders: OrderStore,
    shifts: DriverShiftStore,
    dispatch: DispatchStore;
  const location = systemIdGen.next(),
    manager = systemIdGen.next();
  const actor = { employeeId: manager, deviceId: systemIdGen.next() },
    clock = fakeClock('2026-11-08T20:00:00Z');
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_cash_capture');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    cash = new CashStore(db, clock, systemIdGen);
    orders = new OrderStore(db, clock, systemIdGen);
    shifts = new DriverShiftStore(db, clock, systemIdGen);
    dispatch = new DispatchStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  const manage = (command: Parameters<DispatchStore['execute']>[1]) =>
    dispatch.execute(location, command, { actor, key: systemIdGen.next(), canManage: true });
  async function fixture(depart = true) {
    const driver = systemIdGen.next(),
      shiftId = systemIdGen.next(),
      orderId = systemIdGen.next(),
      runId = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id: driver,
        location_id: location,
        display_name: 'Synthetic driver',
        role_id: 'DRIVER',
        active: true,
        pin_hash: 'test',
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await shifts.execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2000 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    // Q-82: a driver leaves only clocked in (the bank each test issues itself).
    await clockInDriver(db, { locationId: location, employeeId: driver, clock });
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
        subtotalCents: 8001,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 8001,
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
    // Q-82: a run leaves only with a bank; fixture(false) leaves the bank to the test.
    const bank = depart
      ? await issueDriverBank(db, { locationId: location, shiftId, clock })
      : undefined;
    if (depart)
      await manage({
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId, expectedRevision: 1 }],
      });
    const command = {
      type: 'CAPTURE_CASH' as const,
      shiftId,
      expectedVersion: 0,
      orderId,
      expectedRevision: 2,
      amountCents: 3000,
      tenderedCents: 5000,
    };
    if (bank) command.expectedVersion = bank.version;
    const context = {
      actor: { ...actor, employeeId: driver },
      key: systemIdGen.next() as string,
      canManage: false,
    };
    // Leave later, e.g. once the test has issued the bank (Q-82: no bank, no departure).
    const leave = () =>
      manage({
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId, expectedRevision: 1 }],
      });
    return { driver, shiftId, orderId, runId, command, context, leave };
  }
  it('daily close counts a driver collection once and treats bank and hand-in as register transfers', async () => {
    const f = await fixture(false);
    const close = new DailyCloseStore(db);
    const before = await close.preview(location, '2026-11-08', clock.now());
    const drawerId = systemIdGen.next();
    const context = () => ({ actor, key: systemIdGen.next(), canManage: true });
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Synthetic close drawer', openingCents: 10000 },
      context(),
    );
    await cash.execute(
      location,
      {
        type: 'ISSUE_BANK',
        shiftId: f.command.shiftId,
        expectedVersion: 0,
        drawerId,
        amountCents: 2000,
        reason: 'Synthetic bank',
      },
      context(),
    );
    await f.leave();
    await cash.execute(location, { ...f.command, expectedVersion: 1 }, f.context);
    const collected = await close.preview(location, '2026-11-08', clock.now());
    expect(collected.totals.tenders.cash.netCents - before.totals.tenders.cash.netCents).toBe(3000);
    expect(collected.totals.tenders.driverCashCents - before.totals.tenders.driverCashCents).toBe(
      3000,
    );
    expect(collected.totals.tenders.counterCashCents).toBe(before.totals.tenders.counterCashCents);
    expect(collected.totals.register.movementCents - before.totals.register.movementCents).toBe(
      8000,
    );
    await cash.execute(
      location,
      {
        type: 'HAND_IN',
        shiftId: f.command.shiftId,
        expectedVersion: 2,
        drawerId,
        amountCents: 5000,
        reason: 'Synthetic bank and takings returned',
      },
      context(),
    );
    const after = await close.preview(location, '2026-11-08', clock.now());
    expect(after.totals.tenders).toEqual(collected.totals.tenders);
    expect(after.totals.register.movementCents - before.totals.register.movementCents).toBe(13000);
    expect(after.totals.register.bankIssuedCents - before.totals.register.bankIssuedCents).toBe(
      2000,
    );
    expect(after.totals.register.handedInCents - before.totals.register.handedInCents).toBe(5000);
  });

  it('cannot collect cash already reserved by an unresolved card attempt', async () => {
    const f = await fixture();
    const attempts = new PaymentAttemptStore(db, clock, systemIdGen);
    await attempts.reserve(
      location,
      {
        attemptId: systemIdGen.next(),
        orderId: f.orderId,
        expectedRevision: 2,
        baseCents: 6000,
        tipCents: 0,
        currency: 'usd',
        captureMode: 'AUTOMATIC',
        binding: {
          provider: 'stripe',
          environment: 'TEST',
          accountId: 'synthetic',
          terminalLocationId: 'synthetic',
          readerId: 'synthetic',
        },
      },
      { actor, key: systemIdGen.next(), canCollect: true },
    );
    await expect(cash.execute(location, f.command, f.context)).rejects.toMatchObject({
      kind: 'AMOUNT_EXCEEDS_DUE',
    });
    await expect(
      cash.execute(location, { ...f.command, amountCents: 2001 }, f.context),
    ).resolves.toMatchObject({ remainingCents: 6000 });
  });
  it('applies a reserved capture after unreserved cash collection with its original receipt identity', async () => {
    const f = await fixture(),
      attemptId = systemIdGen.next();
    const attempts = new PaymentAttemptStore(db, clock, systemIdGen);
    const binding = {
      provider: 'stripe',
      environment: 'TEST' as const,
      accountId: 'synthetic',
      terminalLocationId: 'synthetic',
      readerId: 'synthetic',
    };
    await attempts.reserve(
      location,
      {
        attemptId,
        orderId: f.orderId,
        expectedRevision: 2,
        baseCents: 6000,
        tipCents: 0,
        currency: 'usd',
        captureMode: 'AUTOMATIC',
        binding,
      },
      { actor, key: systemIdGen.next(), canCollect: true },
    );
    await attempts.bindReference(location, attemptId, binding, 'mixed-capture');
    await cash.execute(location, { ...f.command, amountCents: 2001 }, f.context);
    const inbox = new VerifiedCardInboxStore(db, clock, systemIdGen);
    const input = {
      source: 'POLL' as const,
      eventRef: systemIdGen.next(),
      actor,
      capture: {
        status: 'CAPTURED',
        attemptId,
        orderId: f.orderId,
        expectedRevision: 2,
        providerScope: { provider: binding.provider, environment: binding.environment },
        providerAccountId: binding.accountId,
        providerRef: 'mixed-capture',
        amountCents: 6000,
        tipCents: 0,
        capturedAt: clock.now().toISOString(),
      },
    };
    const observed = await inbox.observe(location, input);
    const applied = await inbox.apply(location, observed.id);
    expect(applied).toMatchObject({ state: 'APPLIED', result: { orderRevision: 4 } });
    const repeat = await inbox.observe(location, { ...input, eventRef: systemIdGen.next() });
    expect((await inbox.apply(location, repeat.id)).result).toEqual(applied.result);
    expect(await orders.get(f.orderId)).toMatchObject({ paymentStatus: 'PAID', revision: 4 });
    expect(await attempts.get(location, attemptId)).toMatchObject({ state: 'CAPTURED' });
  });
  it('serializes a competing cash payment and reservation under the same order lock', async () => {
    const f = await fixture();
    const attempts = new PaymentAttemptStore(db, clock, systemIdGen);
    const results = await Promise.allSettled([
      attempts.reserve(
        location,
        {
          attemptId: systemIdGen.next(),
          orderId: f.orderId,
          expectedRevision: 2,
          baseCents: 6000,
          tipCents: 0,
          currency: 'usd',
          captureMode: 'AUTOMATIC',
          binding: {
            provider: 'stripe',
            environment: 'TEST',
            accountId: 'synthetic',
            terminalLocationId: 'synthetic',
            readerId: 'synthetic',
          },
        },
        { actor, key: systemIdGen.next(), canCollect: true },
      ),
      cash.execute(location, f.command, f.context),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const money = await sql<{ total: string }>`SELECT (
      COALESCE((SELECT sum(amount_cents) FROM payments WHERE order_id=${f.orderId}),0) +
      COALESCE((SELECT sum(base_cents) FROM payment_attempts WHERE order_id=${f.orderId} AND state='RESERVED'),0))::text AS total`.execute(
      db,
    );
    expect(Number(money.rows[0]!.total)).toBeLessThanOrEqual(8001);
  });
  it('captures partial then full payment after return, returns exact change, and replays once after restart', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([
      cash.execute(location, f.command, f.context),
      cash.execute(location, f.command, f.context),
    ]);
    expect(a).toEqual(b);
    const notifications = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'cash.changed')
      .execute();
    expect(
      notifications.find((n) => (n.payload as { commandId?: string }).commandId === a.commandId)
        ?.payload,
    ).toEqual({ commandId: a.commandId, shiftId: f.shiftId, version: 2 });
    expect(a).toMatchObject({
      version: 2,
      orderRevision: 3,
      changeCents: 2000,
      remainingCents: 5001,
    });
    expect(await orders.get(f.orderId)).toMatchObject({
      revision: 3,
      paymentStatus: 'PARTIALLY_PAID',
      fulfillmentStatus: 'OUT_FOR_DELIVERY',
    });
    await manage({
      type: 'DELIVER',
      runId: f.runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
    });
    await manage({ type: 'RETURN', runId: f.runId, expectedVersion: 2 });
    const full = await cash.execute(
      location,
      {
        ...f.command,
        expectedVersion: 2,
        expectedRevision: 4,
        amountCents: 5001,
        tenderedCents: 10000,
      },
      { ...f.context, key: 'full' },
    );
    expect(full).toMatchObject({
      version: 3,
      orderRevision: 5,
      changeCents: 4999,
      remainingCents: 0,
    });
    expect(await orders.get(f.orderId)).toMatchObject({
      paymentStatus: 'PAID',
      fulfillmentStatus: 'DELIVERED',
    });
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new CashStore(restarted, clock, systemIdGen).execute(location, f.command, f.context),
      ).toEqual(a);
    } finally {
      await restarted.destroy();
    }
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      version: 3,
      projection: { cashBalanceCents: 8001, declaredCashTipsCents: 0 },
    });
    expect(
      await db.selectFrom('payments').selectAll().where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(2);
    const entries = await db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', f.orderId)
      .execute();
    expect(entries.filter((e) => e.type === 'OrderCashCaptured')).toHaveLength(2);
  });
  it('rejects wrong driver, changed retries, stale revisions and excess due without recording cash', async () => {
    const f = await fixture();
    await expect(cash.execute(location, f.command, { ...f.context, actor })).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await expect(
      cash.execute(location, { ...f.command, expectedRevision: 1 }, f.context),
    ).rejects.toMatchObject({ kind: 'CONFLICT' });
    await expect(
      cash.execute(location, { ...f.command, amountCents: 8002, tenderedCents: 10000 }, f.context),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDS_DUE' });
    await cash.execute(location, f.command, f.context);
    await expect(
      cash.execute(location, { ...f.command, amountCents: 3001 }, f.context),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      version: 2,
      projection: { cashBalanceCents: 3000 },
    });
  });
  it('allows only one of two different concurrent collection commands at the reviewed versions', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([
      cash.execute(location, f.command, f.context),
      cash.execute(location, f.command, { ...f.context, key: 'competing-capture' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
      { reason: { kind: 'CONFLICT' } },
    ]);
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      version: 2,
      projection: { cashBalanceCents: 3000 },
    });
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
  });
  it('keeps captured cash intact when a later failed delivery is cancelled and rejects further collection', async () => {
    const f = await fixture();
    await cash.execute(location, f.command, f.context);
    await manage({
      type: 'REPORT_FAILURE',
      runId: f.runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
      reason: 'Customer changed mind',
    });
    await manage({
      type: 'RESOLVE_CANCEL',
      runId: f.runId,
      expectedVersion: 2,
      orderId: f.orderId,
      expectedRevision: 4,
      reason: 'Manager cancellation; refund separately',
    });
    expect(await orders.get(f.orderId)).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      paymentStatus: 'PARTIALLY_PAID',
    });
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      projection: { cashBalanceCents: 3000 },
    });
    await expect(
      cash.execute(
        location,
        { ...f.command, expectedVersion: 2, expectedRevision: 5 },
        { ...f.context, key: 'after-cancel' },
      ),
    ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
    await expect(
      db
        .updateTable('payments')
        .set({ amount_cents: 1 })
        .where('order_id', '=', f.orderId)
        .execute(),
    ).rejects.toThrow();
    await expect(
      db.deleteFrom('payments').where('order_id', '=', f.orderId).execute(),
    ).rejects.toThrow();
  });
  it('blocks collection on failed and reassigned delivery attempts', async () => {
    const f = await fixture();
    await manage({
      type: 'REPORT_FAILURE',
      runId: f.runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
      reason: 'No answer',
    });
    await expect(
      cash.execute(location, { ...f.command, expectedRevision: 3 }, f.context),
    ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
    await manage({
      type: 'RESOLVE_RETRY',
      runId: f.runId,
      expectedVersion: 2,
      orderId: f.orderId,
      expectedRevision: 3,
      reason: 'Manager retry',
      foodReady: true,
    });
    await expect(
      cash.execute(location, { ...f.command, expectedRevision: 4 }, f.context),
    ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      version: 1,
      projection: { cashBalanceCents: 0 },
    });
  });
  it('rolls back payment, order event, ledger, receipt and cash state on late failure', async () => {
    const f = await fixture(),
      before = await orders.get(f.orderId),
      ledger = new LedgerStore(db, clock, systemIdGen),
      balances = await ledger.balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue),
      spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'cash.changed') throw new Error('Late failure');
        return original(trx, input);
      });
    try {
      await expect(cash.execute(location, f.command, f.context)).rejects.toThrow('Late failure');
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toEqual(before);
    expect(await ledger.balances(location)).toEqual(balances);
    expect(
      await db.selectFrom('payments').selectAll().where('order_id', '=', f.orderId).execute(),
    ).toEqual([]);
    expect(await cash.get(location, f.shiftId)).toMatchObject({ version: 1 });
    expect(await cash.execute(location, f.command, f.context)).toMatchObject({ version: 2 });
  });
  it('rejects a payment event and revision falsely claiming a partial capture fully paid the order', async () => {
    const f = await fixture(),
      original = orders.reviseInTransaction.bind(orders);
    const spy = vi
      .spyOn(OrderStore.prototype, 'reviseInTransaction')
      .mockImplementation((trx, id, revision, write, options) =>
        original(
          trx,
          id,
          revision,
          {
            ...write,
            snapshot: { ...write.snapshot, paymentStatus: 'PAID' },
            events: write.events.map((e) =>
              e.type === 'OrderCashCaptured' ? { ...e, capturedCents: 8001 } : e,
            ),
          },
          options,
        ),
      );
    try {
      await expect(cash.execute(location, f.command, f.context)).rejects.toThrow(
        'Cash capture needs its matching payment event and revision',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toMatchObject({ revision: 2, paymentStatus: 'UNPAID' });
    expect(await cash.get(location, f.shiftId)).toMatchObject({ version: 1 });
  });
  it('does not dispatch new work after cash settlement, and serializes concurrent departure against settlement', async () => {
    for (const concurrent of [false, true]) {
      const f = await fixture(false);
      const settle = {
        type: 'SETTLE' as const,
        shiftId: f.shiftId,
        expectedVersion: 0,
        expectedBalanceCents: 0,
        receiptsReceived: true as const,
        allCashReceived: true as const,
      };
      const depart = {
        type: 'DEPART' as const,
        runId: f.runId,
        shiftId: f.shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId: f.orderId, expectedRevision: 1 }],
      };
      const context = { actor, canManage: true, key: systemIdGen.next() };
      if (!concurrent) {
        await cash.execute(location, settle, context);
        await expect(manage(depart)).rejects.toMatchObject({ kind: 'SHIFT_SETTLED' });
        expect(
          (await shifts.roster(location)).drivers.find((d) => d.employeeId === f.driver),
        ).toMatchObject({ eligible: false });
      } else {
        const results = await Promise.allSettled([
          cash.execute(location, settle, context),
          manage(depart),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      }
    }
  });
  it('blocks settlement during a run and unpaid delivered work even without a bank issue', async () => {
    const f = await fixture();
    const settle = {
      type: 'SETTLE' as const,
      shiftId: f.shiftId,
      expectedVersion: 1,
      expectedBalanceCents: 0,
      receiptsReceived: true as const,
      allCashReceived: true as const,
    };
    const context = { actor, canManage: true, key: 'unpaid-settle' };
    await expect(cash.execute(location, settle, context)).rejects.toMatchObject({
      kind: 'ACTIVE_RUN',
    });
    await manage({
      type: 'DELIVER',
      runId: f.runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
    });
    await manage({ type: 'RETURN', runId: f.runId, expectedVersion: 2 });
    await expect(cash.execute(location, settle, context)).rejects.toMatchObject({
      kind: 'UNPAID_ORDERS',
    });
    await expect(
      shifts.execute(
        location,
        { type: 'CLOSE', shiftId: f.shiftId, expectedVersion: 1 },
        { actor, key: 'unpaid-close', canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'SETTLEMENT_REQUIRED' });
    await cash.execute(
      location,
      { ...f.command, expectedRevision: 3, amountCents: 8001, tenderedCents: 8001 },
      f.context,
    );
    const drawerId = systemIdGen.next();
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: drawerId, openingCents: 0 },
      { ...context, key: drawerId },
    );
    await cash.execute(
      location,
      {
        type: 'HAND_IN',
        shiftId: f.shiftId,
        expectedVersion: 2,
        drawerId,
        amountCents: 8001,
        reason: 'Actual cash and receipts received',
      },
      { ...context, key: 'settlement-hand-in' },
    );
    await cash.execute(location, { ...settle, expectedVersion: 3 }, context);
    expect(await cash.get(location, f.shiftId)).toMatchObject({
      status: 'SETTLED',
      projection: { cashBalanceCents: 0 },
      settlement: { cashCapturedCents: 8001, cashHandedInCents: 8001, varianceCents: 0 },
    });
  });
  it('rejects total-changing edits after capture but preserves nonfinancial revisions', async () => {
    const f = await fixture();
    await cash.execute(location, f.command, f.context);
    const current = (await orders.get(f.orderId))!;
    if (!current.quote.ok) throw new Error('Priced fixture');
    const write = {
      snapshot: {
        ...current,
        revision: current.revision + 1,
        quote: { ...current.quote, totalCents: 8002 },
      },
      events: [{ type: 'FulfillmentSet' as const, fulfillment: current.fulfillment }],
      actor,
      occurredAt: clock.now(),
    };
    await expect(orders.revise(f.orderId, current.revision, write)).rejects.toThrow(
      'captured payment',
    );
    expect(
      await orders.revise(f.orderId, current.revision, {
        ...write,
        snapshot: { ...write.snapshot, quote: current.quote },
      }),
    ).toMatchObject({ paymentStatus: 'PARTIALLY_PAID' });
  });
});
