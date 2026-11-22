import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { OrderSnapshotSchema, type OrderSnapshot } from '@cassidys/contracts';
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
import { LedgerStore } from '../src/accounting/ledger';
import { TenderStore } from '../src/accounting/tender';
import { CashStore } from '../src/accounting/cash';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { readyDriver, settleDriverBank } from './helpers/ready-driver';

/**
 * M6-T06b: a payment recorded at the counter can be taken back in full: the wrong button,
 * recorded by mistake, or the money was given back. The undo is its own record with who did
 * it and who approved it; nothing is ever edited or deleted.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('undoing a recorded payment (M6-T06b)', () => {
  let db: Db, menuId: string, orders: OrderStore, tenders: TenderStore, ledger: LedgerStore;
  let databaseUrl: string;
  const location = systemIdGen.next();
  const cashier = systemIdGen.next(),
    manager = systemIdGen.next(),
    deviceId = systemIdGen.next();
  const actor = { employeeId: cashier, deviceId };
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const record = (key: string = systemIdGen.next()) => ({ actor, key, canRecord: true });
  /** A manager at the terminal: holds REFUND. */
  const asManager = (key: string = systemIdGen.next()) => ({
    actor: { employeeId: manager, deviceId },
    key,
    canRecord: true,
    canRefund: true,
  });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_undo');
    databaseUrl = url;
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    tenders = new TenderStore(db, clock, systemIdGen);
    ledger = new LedgerStore(db, clock, systemIdGen);
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: 'x',
      })
      .execute();
    for (const [id, name, role] of [
      [cashier, 'Sam', 'CASHIER'],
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

  async function order(
    totalCents = 2189,
    type: 'PICKUP' | 'DELIVERY' = 'PICKUP',
    fulfillmentStatus: OrderSnapshot['fulfillmentStatus'] = 'READY',
  ) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus,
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
      occurredAt: clock.now(),
    });
    return id;
  }
  /** A sent order paid at the counter: revision 2. */
  async function paid(
    tender: 'CASH' | 'CREDIT',
    totalCents = 2189,
    type: 'PICKUP' | 'DELIVERY' = 'PICKUP',
  ) {
    const orderId = await order(totalCents, type);
    const saved = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender,
        amountCents: totalCents,
        ...(tender === 'CASH' ? { tenderedCents: totalCents + 500 } : {}),
      },
      record(),
    );
    return { orderId, paymentId: saved.paymentId, totalCents };
  }
  const undoRequest = (
    f: { orderId: string; paymentId: string },
    over: Record<string, unknown> = {},
  ) => ({
    paymentId: f.paymentId,
    orderId: f.orderId,
    expectedRevision: 2,
    reason: 'WRONG_BUTTON',
    ...over,
  });
  const balance = async (kind: string) =>
    (await ledger.balances(location)).find((b) => b.kind === kind)?.balanceCents ?? 0;
  const status = async (orderId: string) => (await orders.get(orderId))?.paymentStatus;
  const rows = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['tender_type', 'amount_cents', 'reverses_payment_id'])
      .where('order_id', '=', orderId)
      .orderBy('order_revision')
      .execute();

  it('takes back a cash payment pressed by mistake; the same order is then recorded as credit', async () => {
    const cash = await balance('REGISTER_CASH');
    const card = await balance('EXTERNAL_CARD');
    const f = await paid('CASH');
    expect((await balance('REGISTER_CASH')) - cash).toBe(2189);
    const key = systemIdGen.next();
    const undone = await tenders.undo(location, undoRequest(f), asManager(key));
    expect(undone).toMatchObject({
      paymentId: f.paymentId,
      orderId: f.orderId,
      orderRevision: 3,
      tender: 'CASH',
      amountCents: 2189,
    });
    // The order owes again and the register no longer counts the money.
    expect(await status(f.orderId)).toBe('UNPAID');
    expect(await balance('REGISTER_CASH')).toBe(cash);
    expect(await rows(f.orderId)).toEqual([
      { tender_type: 'CASH', amount_cents: 2189, reverses_payment_id: null },
      { tender_type: 'CASH', amount_cents: -2189, reverses_payment_id: f.paymentId },
    ]);
    // The same press again: the same answer, nothing more written.
    expect(await tenders.undo(location, undoRequest(f), asManager(key))).toEqual(undone);
    expect(await rows(f.orderId)).toHaveLength(2);
    // A second undo of the same payment is refused.
    await expect(
      tenders.undo(location, undoRequest(f, { expectedRevision: 3 }), asManager()),
    ).rejects.toMatchObject({ kind: 'ALREADY_UNDONE' });
    // Recorded again the right way: credit.
    await tenders.record(
      location,
      { orderId: f.orderId, expectedRevision: 3, tender: 'CREDIT', amountCents: 2189 },
      record(),
    );
    expect(await status(f.orderId)).toBe('PAID');
    expect(await balance('REGISTER_CASH')).toBe(cash);
    expect((await balance('EXTERNAL_CARD')) - card).toBe(2189);
    // Who took it back, and why, is on record.
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'reason', 'details'])
      .where('target_id', '=', f.paymentId)
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'TENDER_UNDONE',
      actor_employee_id: manager,
      reason: 'WRONG_BUTTON',
      details: { orderId: f.orderId, tender: 'CASH', amountCents: 2189, approvedBy: manager },
    });
    // The payment list shows the first payment as undone and only the new one as undoable.
    const list = await tenders.forOrder(location, f.orderId);
    expect(list?.payments.map((p) => [p.tender, p.amountCents, p.undone, p.canUndo])).toEqual([
      ['CASH', 2189, true, false],
      ['CREDIT', 2189, false, true],
    ]);
    expect(list?.payments[0]?.recordedBy).toBe('Sam');
  });

  it('gives the money back on a cancelled order: nothing stays held for the customer', async () => {
    const card = await balance('EXTERNAL_CARD');
    const orderId = await order(4250, 'PICKUP', 'CANCELLED');
    // A paid order that was cancelled afterwards (written by hand: cancelling is not this store's job).
    const live = await paid('CREDIT', 4250);
    await db.transaction().execute(async (trx) => {
      const current = await orders.get(live.orderId);
      if (!current) throw new Error('missing order');
      await orders.reviseInTransaction(trx, live.orderId, current.revision, {
        snapshot: { ...current, revision: current.revision + 1, fulfillmentStatus: 'CANCELLED' },
        events: [{ type: 'OrderCancelled', reason: 'customer left' }],
        actor,
        occurredAt: clock.now(),
      });
    });
    expect((await balance('EXTERNAL_CARD')) - card).toBe(4250);
    await tenders.undo(
      location,
      undoRequest(live, {
        expectedRevision: 3,
        reason: 'MONEY_RETURNED',
        note: 'refunded on the terminal',
      }),
      asManager(),
    );
    expect(await balance('EXTERNAL_CARD')).toBe(card);
    expect(await status(live.orderId)).toBe('UNPAID');
    // An order cancelled unpaid has nothing to undo.
    expect((await tenders.forOrder(location, orderId))?.payments).toEqual([]);
  });

  it('needs REFUND, or a manager approval for exactly this undo, spent once', async () => {
    const f = await paid('CREDIT', 1500);
    const asCashier = () => ({ ...record(), canRefund: false });
    await expect(tenders.undo(location, undoRequest(f), asCashier())).rejects.toMatchObject({
      kind: 'FORBIDDEN',
    });
    await expect(
      tenders.undo(location, undoRequest(f), { ...asManager(), canRecord: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    const session = systemIdGen.next();
    await db
      .insertInto('staff_sessions')
      .values({
        id: session,
        location_id: location,
        employee_id: cashier,
        device_id: deviceId,
        token_hash: createHash('sha256').update(session).digest('hex'),
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    const challenge = createHash('sha256').update('this undo').digest('hex');
    const overrideId = systemIdGen.next();
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: location,
        approved_by_employee_id: manager,
        requested_by_session_id: session,
        device_id: deviceId,
        permission: 'REFUND',
        reason: 'wrong button',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 60_000),
        consumed_at: null,
        challenge,
      })
      .execute();
    const approval = { overrideId, sessionId: session, challenge };
    // An approval for something else, or asked from another session, does not count.
    await expect(
      tenders.undo(location, undoRequest(f), {
        ...asCashier(),
        approval: { ...approval, challenge: 'another change' },
      }),
    ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
    await expect(
      tenders.undo(location, undoRequest(f), {
        ...asCashier(),
        approval: { ...approval, sessionId: systemIdGen.next() },
      }),
    ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
    expect(await status(f.orderId)).toBe('PAID');
    await tenders.undo(location, undoRequest(f), { ...asCashier(), approval });
    expect(await status(f.orderId)).toBe('UNPAID');
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'details'])
      .where('target_id', '=', f.paymentId)
      .orderBy('action')
      .execute();
    expect(audit.map((a) => [a.action, a.actor_employee_id])).toEqual([
      ['MANAGER_OVERRIDE_USED', manager],
      ['TENDER_UNDONE', cashier],
    ]);
    expect(audit[1]?.details).toMatchObject({ approvedBy: manager, overrideId });
    // The approval is spent: it undoes nothing else.
    const g = await paid('CREDIT', 1500);
    await expect(
      tenders.undo(location, undoRequest(g), { ...asCashier(), approval }),
    ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
    expect(await status(g.orderId)).toBe('PAID');
  });

  it('refuses what it must not undo', async () => {
    const f = await paid('CASH');
    const ask = (over: Record<string, unknown>) =>
      tenders.undo(location, undoRequest(f, over), asManager());
    await expect(ask({ expectedRevision: 1 })).rejects.toMatchObject({ kind: 'CONFLICT' });
    await expect(ask({ paymentId: systemIdGen.next() })).rejects.toMatchObject({
      kind: 'NOT_FOUND',
    });
    await expect(ask({ orderId: systemIdGen.next() })).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    await expect(ask({ reason: 'BECAUSE' })).rejects.toThrow();
    // A payment of another order named with this order.
    const other = await paid('CASH');
    await expect(ask({ paymentId: other.paymentId })).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    // A completed order keeps its payment: it could not be paid again.
    await db.transaction().execute(async (trx) => {
      const current = await orders.get(other.orderId);
      if (!current) throw new Error('missing order');
      await orders.reviseInTransaction(trx, other.orderId, current.revision, {
        snapshot: { ...current, revision: current.revision + 1, fulfillmentStatus: 'COMPLETED' },
        events: [{ type: 'OrderCompleted' }],
        actor,
        occurredAt: clock.now(),
      });
    });
    await expect(
      tenders.undo(location, undoRequest(other, { expectedRevision: 3 }), asManager()),
    ).rejects.toMatchObject({ kind: 'NOT_UNDOABLE' });
    expect((await tenders.forOrder(location, other.orderId))?.payments[0]?.canUndo).toBe(false);
    expect(await status(f.orderId)).toBe('PAID');
    expect(await status(other.orderId)).toBe('PAID');
  });

  it('two managers undoing the same payment at once take it back once', async () => {
    const cash = await balance('REGISTER_CASH');
    const f = await paid('CASH', 1999);
    const press = () =>
      tenders.undo(location, undoRequest(f), asManager()).then(
        () => 'undone',
        (e: unknown) => (e instanceof Error ? e.message : 'error'),
      );
    const outcomes = await Promise.all([press(), press()]);
    expect(outcomes.filter((o) => o === 'undone')).toHaveLength(1);
    expect(await rows(f.orderId)).toHaveLength(2);
    expect(await balance('REGISTER_CASH')).toBe(cash);
    expect(await status(f.orderId)).toBe('UNPAID');
  });

  it('an undone order can change like any unpaid order; a paid one still holds its total', async () => {
    const f = await paid('CASH', 1000);
    const retotal = async (totalCents: number) =>
      db.transaction().execute(async (trx) => {
        const current = await orders.get(f.orderId);
        if (!current?.quote.ok) throw new Error('missing order');
        await orders.reviseInTransaction(trx, f.orderId, current.revision, {
          snapshot: {
            ...current,
            revision: current.revision + 1,
            quote: { ...current.quote, subtotalCents: totalCents, totalCents },
          },
          events: [{ type: 'OrderReady' }],
          actor,
          occurredAt: clock.now(),
        });
      });
    // Paid: the total is held (the customer paid exactly this).
    await expect(retotal(1299)).rejects.toThrow(/payment adjustment/);
    await tenders.undo(location, undoRequest(f, { reason: 'NOT_PAID' }), asManager());
    // Nothing is paid any more: the customer adds a drink, then pays the new total.
    await retotal(1299);
    const now = await orders.get(f.orderId);
    await tenders.record(
      location,
      {
        orderId: f.orderId,
        expectedRevision: now?.revision ?? 0,
        tender: 'CASH',
        amountCents: 1299,
        tenderedCents: 2000,
      },
      record(),
    );
    expect(await status(f.orderId)).toBe('PAID');
    await expect(retotal(1500)).rejects.toThrow(/payment adjustment/);
  });

  /** A driver on an open shift, and a delivery order sent out on it. */
  async function onTheRoad(orderId: string, expectedRevision: number) {
    const driver = systemIdGen.next(),
      shiftId = systemIdGen.next();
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
    const manage = () => ({ actor, key: systemIdGen.next() as string, canManage: true });
    await new DriverShiftStore(db, clock, systemIdGen).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2000 },
      manage(),
    );
    // Q-82: a driver leaves only clocked in and with a bank.
    const { drawerId } = await readyDriver(db, {
      locationId: location,
      shiftId,
      employeeId: driver,
      clock,
    });
    const runId = systemIdGen.next();
    const dispatch = new DispatchStore(db, clock, systemIdGen);
    await dispatch.execute(
      location,
      {
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: 1,
        stops: [{ orderId, expectedRevision }],
      },
      manage(),
    );
    return { driver, shiftId, runId, dispatch, manage, drawerId };
  }

  it('a delivery marked credit by mistake is undone, and the driver then collects its cash', async () => {
    const f = await paid('CREDIT', 3000, 'DELIVERY');
    const road = await onTheRoad(f.orderId, 2);
    const cash = new CashStore(db, clock, systemIdGen);
    expect((await cash.view(location, road.shiftId))?.creditCents).toBe(3000);
    const current = await orders.get(f.orderId);
    await tenders.undo(
      location,
      undoRequest(f, { expectedRevision: current?.revision ?? 0 }),
      asManager(),
    );
    // The driver's screen now shows it as cash to collect, and no credit.
    const view = await cash.view(location, road.shiftId);
    expect(view?.creditCents).toBe(0);
    expect(view?.orders[0]).toMatchObject({ dueCents: 3000, collectible: true });
    const collected = await cash.execute(
      location,
      {
        type: 'CAPTURE_CASH',
        shiftId: road.shiftId,
        expectedVersion: view?.cash.version ?? 0,
        orderId: f.orderId,
        expectedRevision: view?.orders[0]?.revision ?? 0,
        amountCents: 3000,
        tenderedCents: 3000,
      },
      { actor: { employeeId: road.driver, deviceId }, key: systemIdGen.next(), canManage: false },
    );
    expect(collected).toBeTruthy();
    expect(await status(f.orderId)).toBe('PAID');
    // Driver cash is the driver's until the driver is cashed out (Q-81): not undone here.
    const list = await tenders.forOrder(location, f.orderId);
    const driverCash = list?.payments.find((p) => p.tender === 'DRIVER_CASH');
    expect(driverCash).toMatchObject({ amountCents: 3000, canUndo: false });
    const after = await orders.get(f.orderId);
    await expect(
      tenders.undo(
        location,
        {
          paymentId: driverCash?.paymentId,
          orderId: f.orderId,
          expectedRevision: after?.revision ?? 0,
          reason: 'NOT_PAID',
        },
        asManager(),
      ),
    ).rejects.toMatchObject({ kind: 'DRIVER_NOT_SETTLED' });
    // Nor by hand: the database refuses a reversal of driver cash not yet handed in.
    await expect(
      forge({ orderId: f.orderId, paymentId: driverCash?.paymentId ?? '' }),
    ).rejects.toThrow(/one whole recorded payment/);
    expect(await status(f.orderId)).toBe('PAID');
  });

  it('once the driver has settled, a delivery`s payment is no longer undone (nobody could collect it)', async () => {
    const f = await paid('CREDIT', 2600, 'DELIVERY');
    const road = await onTheRoad(f.orderId, 2);
    // Delivered, back at the shop, and settled with nothing owed (it was a credit order).
    await road.dispatch.execute(
      location,
      {
        type: 'DELIVER',
        runId: road.runId,
        expectedVersion: 1,
        orderId: f.orderId,
        expectedRevision: 3,
      },
      road.manage(),
    );
    await road.dispatch.execute(
      location,
      { type: 'RETURN', runId: road.runId, expectedVersion: 2 },
      road.manage(),
    );
    // Q-82: the bank goes back into its drawer, then the settlement with nothing owed.
    await settleDriverBank(db, {
      locationId: location,
      shiftId: road.shiftId,
      clock,
      drawerId: road.drawerId,
    });
    const current = await orders.get(f.orderId);
    await expect(
      tenders.undo(
        location,
        undoRequest(f, { expectedRevision: current?.revision ?? 0 }),
        asManager(),
      ),
    ).rejects.toMatchObject({ kind: 'DRIVER_SETTLED' });
    expect(await status(f.orderId)).toBe('PAID');
  });

  /**
   * The store's own undo written by hand, with one thing wrong at a time: what the database
   * refuses when code forgets a rule (or someone writes SQL).
   */
  async function forge(
    f: { orderId: string; paymentId: string },
    wrong: {
      amountCents?: number;
      reverses?: string;
      commandPaymentId?: string;
      journalSourceId?: string;
      eventPaymentId?: string;
      reason?: string;
      tendered?: number;
      audit?: boolean;
      status?: OrderSnapshot['fulfillmentStatus'];
    } = {},
  ) {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('orders as o')
        .innerJoin('order_revisions as r', (j) =>
          j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
        )
        .select('r.snapshot')
        .where('o.id', '=', f.orderId)
        .forUpdate('o')
        .executeTakeFirstOrThrow();
      const current = OrderSnapshotSchema.parse(row.snapshot);
      if (!current.quote.ok) throw new Error('unpriced fixture');
      const original = await trx
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', wrong.reverses ?? f.paymentId)
        .executeTakeFirstOrThrow();
      const cash = original.tender_type === 'CASH';
      const amount = wrong.amountCents ?? original.amount_cents;
      const reversalId = systemIdGen.next(),
        commandId = systemIdGen.next(),
        now = clock.now();
      const journal = await ledger.postInTransaction(
        trx,
        location,
        {
          sourceType: 'TENDER_REVERSED',
          sourceId: wrong.journalSourceId ?? reversalId,
          reason: 'forged',
          postings: [
            { account: { kind: cash ? 'REGISTER_CASH' : 'EXTERNAL_CARD' }, deltaCents: -amount },
            { account: { kind: 'ORDER_CLEARING' }, deltaCents: amount },
          ],
        },
        { actor, key: `forged:${systemIdGen.next()}` },
      );
      await trx
        .insertInto('payments')
        .values({
          id: reversalId,
          location_id: location,
          order_id: f.orderId,
          shift_id: null,
          command_id: commandId,
          journal_id: journal.transactionId,
          tender_type: original.tender_type,
          state: 'CAPTURED',
          amount_cents: -amount,
          tip_cents: 0,
          tendered_cents: cash ? (wrong.tendered ?? -amount) : null,
          change_cents: cash ? (wrong.tendered ?? -amount) + amount : null,
          reverses_payment_id: original.id,
          order_revision: current.revision + 1,
          captured_at: now,
        })
        .execute();
      const captured = current.quote.totalCents - amount;
      await orders.reviseInTransaction(trx, f.orderId, current.revision, {
        snapshot: {
          ...current,
          revision: current.revision + 1,
          fulfillmentStatus: wrong.status ?? current.fulfillmentStatus,
          paymentStatus: captured === 0 ? 'UNPAID' : 'PARTIALLY_PAID',
          updatedAt: now.toISOString(),
        },
        events: [
          {
            type: 'OrderPaymentReversed',
            paymentId: wrong.eventPaymentId ?? f.paymentId,
            reversalId,
            amountCents: amount,
            capturedCents: captured,
            totalCents: current.quote.totalCents,
          },
        ],
        actor,
        occurredAt: now,
      });
      await trx
        .insertInto('money_commands')
        .values({
          id: commandId,
          location_id: location,
          shift_id: null,
          command_key: `forged:${systemIdGen.next()}`,
          command_hash: 'f'.repeat(64),
          type: 'REVERSE_TENDER',
          request: JSON.stringify({
            type: 'REVERSE_TENDER',
            paymentId: wrong.commandPaymentId ?? f.paymentId,
            orderId: f.orderId,
            expectedRevision: current.revision,
            reason: wrong.reason ?? 'NOT_PAID',
          }),
          result: '{}',
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      if (wrong.audit !== false)
        await trx
          .insertInto('audit_logs')
          .values({
            id: systemIdGen.next(),
            location_id: location,
            actor_employee_id: actor.employeeId,
            device_id: actor.deviceId,
            action: 'TENDER_UNDONE',
            target_type: 'payment',
            target_id: f.paymentId,
            reason: 'forged',
            details: JSON.stringify({ reversalId }),
            request_id: null,
          })
          .execute();
    });
  }

  it('the database takes back a cashed-out driver`s cash only as money given back on a cancelled order (Q-81)', async () => {
    // The cash versions below are one higher than the money moves: the $0 bank comes first (Q-82).
    const orderId = await order(3000, 'DELIVERY');
    const road = await onTheRoad(orderId, 1);
    const cash = new CashStore(db, clock, systemIdGen);
    await road.dispatch.execute(
      location,
      { type: 'DELIVER', runId: road.runId, expectedVersion: 1, orderId, expectedRevision: 2 },
      road.manage(),
    );
    const { paymentId = '' } = await cash.execute(
      location,
      {
        type: 'CAPTURE_CASH',
        shiftId: road.shiftId,
        expectedVersion: 1,
        orderId,
        expectedRevision: 3,
        amountCents: 3000,
        tenderedCents: 3000,
      },
      { actor: { employeeId: road.driver, deviceId }, key: systemIdGen.next(), canManage: false },
    );
    await road.dispatch.execute(
      location,
      { type: 'RETURN', runId: road.runId, expectedVersion: 2 },
      road.manage(),
    );
    const f = { orderId, paymentId };
    // Not cashed out: refused even as money given back on a cancelled order.
    await expect(forge(f, { reason: 'MONEY_RETURNED', status: 'CANCELLED' })).rejects.toThrow(
      /one whole recorded payment/,
    );
    const drawerId = systemIdGen.next();
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: `Drawer ${drawerId}`, openingCents: 0 },
      road.manage(),
    );
    await cash.execute(
      location,
      {
        type: 'HAND_IN',
        shiftId: road.shiftId,
        expectedVersion: 2,
        drawerId,
        amountCents: 3000,
        reason: 'End of run',
      },
      road.manage(),
    );
    await cash.execute(
      location,
      {
        type: 'SETTLE',
        shiftId: road.shiftId,
        expectedVersion: 3,
        expectedBalanceCents: 0,
        receiptsReceived: true,
        allCashReceived: true,
      },
      road.manage(),
    );
    // Cashed out, but the order is still delivered: it would owe again with nobody to collect.
    await expect(forge(f, { reason: 'MONEY_RETURNED' })).rejects.toThrow(
      /one whole recorded payment/,
    );
    // Cancelled, but not money given back: handed-in cash would leave the books.
    await expect(forge(f, { reason: 'NOT_PAID', status: 'CANCELLED' })).rejects.toThrow(
      /one whole recorded payment/,
    );
    expect(await status(orderId)).toBe('PAID');
    // Money given back on a cancelled order: accepted by the same hand.
    await forge(f, { reason: 'MONEY_RETURNED', status: 'CANCELLED' });
    expect(await status(orderId)).toBe('UNPAID');
  });

  it('the database refuses each broken undo on its own, whoever writes the rows', async () => {
    // The hand-written undo is accepted when nothing is wrong with it...
    const fine = await paid('CASH', 2500);
    await forge(fine);
    expect(await status(fine.orderId)).toBe('UNPAID');
    // ...so each refusal below is the rule named, not a broken fixture.
    const other = await paid('CREDIT', 2500);
    const refused = async (
      wrong: Parameters<typeof forge>[1],
      message: RegExp,
      tender: 'CASH' | 'CREDIT' = 'CREDIT',
    ) => {
      const f = await paid(tender, 2500);
      await expect(forge(f, wrong), String(message)).rejects.toThrow(message);
      expect(await status(f.orderId)).toBe('PAID');
      expect(await rows(f.orderId)).toHaveLength(1);
    };
    await refused({ amountCents: 1000 }, /one whole recorded payment/);
    await refused({ reverses: other.paymentId }, /one whole recorded payment/);
    await refused({ tendered: 0 }, /one whole recorded payment/, 'CASH');
    await refused({ commandPaymentId: other.paymentId }, /match its command/);
    await refused({ reason: 'BECAUSE' }, /match its command/);
    await refused({ journalSourceId: systemIdGen.next() }, /match its journal/);
    await refused({ eventPaymentId: other.paymentId }, /matching order event/);
    await refused({ status: 'COMPLETED' }, /matching order event/);
    await refused({ audit: false }, /audit record/);
    expect(await status(other.orderId)).toBe('PAID');
  });

  it('the database refuses a reversal row that is not a whole, matching undo', async () => {
    const f = await paid('CREDIT', 2500);
    const g = await paid('CREDIT', 2500);
    await tenders.undo(location, undoRequest(g), asManager());
    const real = await db
      .selectFrom('payments')
      .selectAll()
      .where('reverses_payment_id', '=', g.paymentId)
      .executeTakeFirstOrThrow();
    // A copy of a real reversal pointed at another order's payment: nothing of it matches.
    await expect(
      db
        .insertInto('payments')
        .values({
          ...real,
          id: systemIdGen.next(),
          order_id: f.orderId,
          reverses_payment_id: f.paymentId,
          created_txid: undefined,
        })
        .execute(),
    ).rejects.toThrow();
    // A negative amount without a payment to take back is not a payment at all.
    await expect(
      db
        .insertInto('payments')
        .values({
          ...real,
          id: systemIdGen.next(),
          reverses_payment_id: null,
          created_txid: undefined,
        })
        .execute(),
    ).rejects.toThrow();
    // One payment is undone once.
    await expect(
      db
        .insertInto('payments')
        .values({ ...real, id: systemIdGen.next(), order_revision: 9, created_txid: undefined })
        .execute(),
    ).rejects.toThrow();
    expect(await status(f.orderId)).toBe('PAID');
  });

  it('accepts scoped keys through 512 characters for recording and undo, rejecting longer keys', async () => {
    const orderId = await order(1500);
    const request = {
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 1500,
      tenderedCents: 1500,
    };
    await expect(tenders.record(location, request, record('k'.repeat(513)))).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    const payment = await tenders.record(location, request, record('k'.repeat(512)));
    expect(await tenders.record(location, request, record('k'.repeat(512)))).toEqual(payment);
    const undo = undoRequest({ orderId, paymentId: payment.paymentId });
    await expect(tenders.undo(location, undo, asManager('u'.repeat(513)))).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
    const reversed = await tenders.undo(location, undo, asManager('u'.repeat(512)));
    expect(await tenders.undo(location, undo, asManager('u'.repeat(512)))).toEqual(reversed);
  });

  it('the register opens for money at the counter, once per payment, only at a terminal with a drawer (M6-T11)', async () => {
    const opens = () =>
      db
        .selectFrom('drawer_opens')
        .select(['reason', 'payment_id', 'employee_id', 'device_id', 'status', 'printer_id'])
        .where('location_id', '=', location)
        .execute();
    // Every payment above was recorded at a terminal without a drawer: nothing was asked for.
    expect(await opens()).toEqual([]);
    const printer = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: 'Receipt',
        profile: 'escpos',
        transport: 'TCP',
        host: '192.0.2.10',
        port: 9100,
        enabled: true,
      })
      .execute();
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: printer })
      .where('id', '=', deviceId)
      .execute();

    // Cash: one opening, tied to the payment, by the cashier at this terminal.
    const orderId = await order(1500);
    const key = systemIdGen.next();
    const cashRequest = {
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 1500,
      tenderedCents: 2000,
    };
    const cash = await tenders.record(location, cashRequest, record(key));
    expect(await opens()).toEqual([
      {
        reason: 'CASH_PAYMENT',
        payment_id: cash.paymentId,
        employee_id: cashier,
        device_id: deviceId,
        status: 'QUEUED',
        printer_id: printer,
      },
    ]);
    // The same press again (a lost reply) does not open it a second time.
    await tenders.record(location, cashRequest, record(key));
    expect(await opens()).toHaveLength(1);

    // Credit at the counter: the slip goes into the register.
    const credit = await paid('CREDIT');
    expect((await opens()).find((o) => o.payment_id === credit.paymentId)?.reason).toBe(
      'CREDIT_PAYMENT',
    );
    // ...unless the shop turned that off; and never for a delivery (the slip is the driver's).
    const quiet = await order(900);
    await tenders.record(
      location,
      { orderId: quiet, expectedRevision: 1, tender: 'CREDIT', amountCents: 900 },
      { ...record(), drawerOnCredit: false },
    );
    await paid('CREDIT', 2189, 'DELIVERY');
    expect(await opens()).toHaveLength(2);

    // Cash handed back comes out of the register; a wrong button moves no cash.
    const back = await tenders.undo(
      location,
      { paymentId: cash.paymentId, orderId, expectedRevision: 2, reason: 'MONEY_RETURNED' },
      asManager(),
    );
    expect((await opens()).find((o) => o.payment_id === back.reversalId)).toMatchObject({
      reason: 'CASH_RETURNED',
      employee_id: manager,
    });
    // A card refund is keyed on the card terminal: no cash leaves the register.
    await tenders.undo(location, undoRequest(credit, { reason: 'MONEY_RETURNED' }), asManager());
    const wrong = await paid('CASH');
    await tenders.undo(location, undoRequest(wrong), asManager());
    // Three so far, plus the cash payment just taken (and then undone as a wrong button).
    expect((await opens()).map((o) => o.reason).sort()).toEqual([
      'CASH_PAYMENT',
      'CASH_PAYMENT',
      'CASH_RETURNED',
      'CREDIT_PAYMENT',
    ]);

    // A printer that is turned off: the payment is recorded all the same, nothing is asked for.
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printer).execute();
    const closed = await paid('CASH');
    expect(await status(closed.orderId)).toBe('PAID');
    expect(await opens()).toHaveLength(4);
  });

  it('a printer audit and a payment with a drawer both finish without a lock cycle', async () => {
    const printer = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: 'Lock regression',
        profile: 'escpos',
        transport: 'TCP',
        host: '192.0.2.11',
        port: 9100,
        enabled: true,
      })
      .execute();
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: printer })
      .where('id', '=', deviceId)
      .execute();
    const orderId = await order(1500);
    const applicationName = `drawer-lock-${systemIdGen.next()}`;
    const paymentDb = createDb({ connectionString: databaseUrl, applicationName, max: 1 });
    const paymentStore = new TenderStore(paymentDb, clock, systemIdGen);
    let payment: ReturnType<TenderStore['record']> | undefined;
    const auditId = systemIdGen.next();
    try {
      await db.transaction().execute(async (trx) => {
        // Bound a regression's failure; neither failed lock participant can hang the suite.
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        await trx
          .selectFrom('printers')
          .select('id')
          .where('id', '=', printer)
          .forUpdate()
          .executeTakeFirstOrThrow();
        payment = paymentStore.record(
          location,
          {
            orderId,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: 1500,
            tenderedCents: 1500,
          },
          record(),
        );
        // Attach a handler immediately, but still assert the original promise below.
        void payment.catch(() => undefined);
        await expect
          .poll(
            async () => {
              const result = await sql<{ waiting: boolean }>`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE application_name = ${applicationName}
            AND wait_event_type = 'Lock'
          ) AS waiting`.execute(db);
              return result.rows[0]?.waiting;
            },
            { timeout: 3000 },
          )
          .toBe(true);
        // This needs a shared location lock. A payment taking the location before the
        // printer would now deadlock; the hold must precede the location FOR UPDATE.
        await trx
          .insertInto('audit_logs')
          .values({
            id: auditId,
            location_id: location,
            actor_employee_id: manager,
            device_id: deviceId,
            action: 'REGISTER_LOCK_REGRESSION',
            target_type: 'printer',
            target_id: printer,
            details: '{}',
            occurred_at: clock.now(),
            reason: null,
            request_id: null,
          })
          .execute();
      });
      const recorded = await payment;
      expect(recorded?.paymentId).toBeTruthy();
      expect(await status(orderId)).toBe('PAID');
      expect(
        await db.selectFrom('audit_logs').select('id').where('id', '=', auditId).executeTakeFirst(),
      ).toEqual({ id: auditId });
      expect(
        await db
          .selectFrom('drawer_opens')
          .select('payment_id')
          .where('payment_id', '=', recorded!.paymentId)
          .execute(),
      ).toHaveLength(1);
    } finally {
      await payment?.catch(() => undefined);
      await paymentDb.destroy();
    }
  });
});
