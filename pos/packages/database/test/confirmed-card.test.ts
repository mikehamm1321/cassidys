import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import type { DispatchCommand, OrderSnapshot } from '@cassidys/contracts';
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
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { LedgerStore } from '../src/accounting/ledger';
import { OutboxQueue } from '../src/outbox/queue';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('internal confirmed card facts and successful delivery tips', () => {
  let db: Db,
    url: string,
    menuId: string,
    cards: ConfirmedCardStore,
    orders: OrderStore,
    shifts: DriverShiftStore,
    dispatch: DispatchStore,
    cash: CashStore;
  const location = systemIdGen.next(),
    actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() },
    clock = fakeClock('2026-11-08T20:00:00Z');
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_confirmed_card');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    cards = new ConfirmedCardStore(db, clock, systemIdGen);
    orders = new OrderStore(db, clock, systemIdGen);
    shifts = new DriverShiftStore(db, clock, systemIdGen);
    dispatch = new DispatchStore(db, clock, systemIdGen);
    cash = new CashStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  const run = (command: DispatchCommand, key: string = systemIdGen.next()) =>
    dispatch.execute(location, command, { actor, key, canManage: true });
  async function driver() {
    const id = systemIdGen.next(),
      shiftId = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id,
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
      { type: 'OPEN', shiftId, employeeId: id, bankCents: 2000 },
      { actor, key: systemIdGen.next(), canManage: true },
    );
    return { id, shiftId };
  }
  async function fixture() {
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
    const fact = {
      status: 'CAPTURED' as const,
      orderId,
      expectedRevision: 1,
      providerAccountId: 'synthetic-account',
      providerRef: systemIdGen.next(),
      amountCents: 10000,
      tipCents: 3500,
      capturedAt: clock.now().toISOString(),
    };
    return { orderId, fact };
  }
  it('holds tips before driver assignment, then attributes them once to successful delivery', async () => {
    const f = await fixture(),
      d = await driver();
    const [a, b] = await Promise.all([
      cards.record(location, f.fact, { actor }),
      cards.record(location, f.fact, { actor }),
    ]);
    expect(a).toEqual(b);
    expect(await orders.get(f.orderId)).toMatchObject({
      revision: 2,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'READY',
      quote: { totalCents: 10000 },
    });
    const balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    expect(balances.find((b) => b.kind === 'TIPS_HELD')?.balanceCents).toBe(-3500);
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      status: 'UNSTARTED',
      projection: { cardTipsOwedCents: 0 },
    });
    const runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 2 }],
    });
    const deliver = {
      type: 'DELIVER' as const,
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
    };
    const saved = await run(deliver, 'deliver-tip');
    expect(await run(deliver, 'deliver-tip')).toEqual(saved);
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 1,
      projection: { cashBalanceCents: 0, cardTipsOwedCents: 3500 },
    });
    expect(
      (await new LedgerStore(db, clock, systemIdGen).balances(location)).find(
        (b) => b.kind === 'TIPS_HELD',
      )?.balanceCents,
    ).toBe(0);
    await run({ type: 'RETURN', runId, expectedVersion: 2 });
    await expect(
      cash.execute(
        location,
        {
          type: 'SETTLE',
          shiftId: d.shiftId,
          expectedVersion: 1,
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        },
        { actor, key: 'tips-unpaid', canManage: true },
      ),
    ).rejects.toMatchObject({ kind: 'TIPS_OWED' });
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new ConfirmedCardStore(restarted, clock, systemIdGen).record(location, f.fact, {
          actor,
        }),
      ).toEqual(a);
    } finally {
      await restarted.destroy();
    }
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', f.orderId).execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('driver_cash_movements')
        .select('id')
        .where('payment_id', '=', a.paymentId)
        .execute(),
    ).toHaveLength(1);
  });
  it('keeps a failed attempt from earning the successful replacement driver’s tip', async () => {
    const f = await fixture(),
      a = await driver(),
      b = await driver(),
      first = systemIdGen.next(),
      second = systemIdGen.next();
    await cards.record(location, f.fact, { actor });
    await run({
      type: 'DEPART',
      runId: first,
      shiftId: a.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 2 }],
    });
    await run({
      type: 'REPORT_FAILURE',
      runId: first,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 3,
      reason: 'No answer',
    });
    await run({
      type: 'RESOLVE_RETRY',
      runId: first,
      expectedVersion: 2,
      orderId: f.orderId,
      expectedRevision: 4,
      reason: 'Retry confirmed',
      foodReady: true,
    });
    await run({
      type: 'DEPART',
      runId: second,
      shiftId: b.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 5 }],
    });
    await run({
      type: 'DELIVER',
      runId: second,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 6,
    });
    expect(await cash.get(location, a.shiftId)).toMatchObject({
      version: 0,
      projection: { cardTipsOwedCents: 0 },
    });
    expect(await cash.get(location, b.shiftId)).toMatchObject({
      version: 1,
      projection: { cardTipsOwedCents: 3500 },
    });
  });
  it('attributes capture after delivery and rejects changed source facts, stale orders and overpayment', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 1 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
    });
    await expect(cards.record(location, f.fact, { actor })).rejects.toMatchObject({
      kind: 'CONFLICT',
    });
    await expect(
      cards.record(location, { ...f.fact, expectedRevision: 3, amountCents: 10001 }, { actor }),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDS_DUE' });
    const fact = { ...f.fact, expectedRevision: 3 };
    await cards.record(location, fact, { actor });
    await expect(
      cards.record(location, { ...fact, tipCents: 3501 }, { actor }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 1,
      projection: { cardTipsOwedCents: 3500 },
    });
  });
  it('allocates tips from multiple partial captures once, and records a zero-tip capture without zero postings', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await cards.record(location, { ...f.fact, amountCents: 4000, tipCents: 1500 }, { actor });
    expect(await orders.get(f.orderId)).toMatchObject({ paymentStatus: 'PARTIALLY_PAID' });
    await cards.record(
      location,
      {
        ...f.fact,
        providerRef: systemIdGen.next(),
        expectedRevision: 2,
        amountCents: 6000,
        tipCents: 2000,
      },
      { actor },
    );
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 3 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 4,
    });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 2,
      projection: { cardTipsOwedCents: 3500 },
    });
    expect((await cash.get(location, d.shiftId))?.projection.unpaidCardTips).toHaveLength(2);
    const zero = await fixture();
    const saved = await cards.record(location, { ...zero.fact, tipCents: 0 }, { actor });
    const payment = await db
      .selectFrom('payments')
      .select('journal_id')
      .where('id', '=', saved.paymentId)
      .executeTakeFirstOrThrow();
    expect(
      await db
        .selectFrom('journal_postings')
        .select('delta_cents')
        .where('transaction_id', '=', payment.journal_id)
        .execute(),
    ).toHaveLength(2);
    await expect(
      cards.record(location, { ...zero.fact, providerRef: f.fact.providerRef }, { actor }),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });
  it('rejects a confirmed-card event and revision that overstate actual captured payment', async () => {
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
              e.type === 'OrderCardCaptured' ? { ...e, capturedCents: 10000 } : e,
            ),
          },
          options,
        ),
      );
    try {
      await expect(
        cards.record(location, { ...f.fact, amountCents: 3000 }, { actor }),
      ).rejects.toThrow('Card capture needs its matching payment event and revision');
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toMatchObject({ revision: 1, paymentStatus: 'UNPAID' });
  });
  it('rolls back capture, order, source receipt and earned tip when its final notification fails', async () => {
    const f = await fixture(),
      d = await driver(),
      runId = systemIdGen.next();
    await run({
      type: 'DEPART',
      runId,
      shiftId: d.shiftId,
      expectedShiftVersion: 1,
      stops: [{ orderId: f.orderId, expectedRevision: 1 }],
    });
    await run({
      type: 'DELIVER',
      runId,
      expectedVersion: 1,
      orderId: f.orderId,
      expectedRevision: 2,
    });
    const fact = { ...f.fact, expectedRevision: 3 },
      balances = await new LedgerStore(db, clock, systemIdGen).balances(location);
    const original = OutboxQueue.enqueue.bind(OutboxQueue),
      spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation(async (trx, input) => {
        if (input.eventType === 'card.capture-recorded')
          throw new Error('Capture notification failed');
        return original(trx, input);
      });
    try {
      await expect(cards.record(location, fact, { actor })).rejects.toThrow(
        'Capture notification failed',
      );
    } finally {
      spy.mockRestore();
    }
    expect(await orders.get(f.orderId)).toMatchObject({ revision: 3, paymentStatus: 'UNPAID' });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      version: 0,
      projection: { cardTipsOwedCents: 0 },
    });
    expect(await new LedgerStore(db, clock, systemIdGen).balances(location)).toEqual(balances);
    expect(await cards.record(location, fact, { actor })).toHaveProperty('paymentId');
  });
});
