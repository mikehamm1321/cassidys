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
import { createMigrator, migrateToLatest, resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { LedgerStore } from '../src/accounting/ledger';
import { CashStore } from '../src/accounting/cash';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { TenderStore } from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { CreditPaymentError, creditBalance } from '../src/customers/credit-payments';
import { movesOnlyMoney } from '../src/production/routing';
import { departFor } from './helpers/plan-stop';

/**
 * ADR-0019 (owner, 2026-11-24: "Full payment"): the credit on a customer's file pays for an
 * order: a third recorded tender beside Cash and Credit, with a manager's approval every
 * time. Written with its ledger entry or not at all; taken back by an undo or a cancel.
 * The rules: docs/specifications/CUSTOMER_CREDITS.md section 5.
 */
const base = testDatabaseBaseUrl();
const id = () => systemIdGen.next();

describe.skipIf(!base)('paying with customer credit (ADR-0019)', () => {
  let db: Db, databaseUrl: string, menuId: string;
  let orders: OrderStore, tenders: TenderStore, ledger: LedgerStore;
  let cashierSession: string;
  const location = id();
  const cashier = id(),
    manager = id(),
    deviceId = id();
  const actor = { employeeId: cashier, deviceId };
  const clock = fakeClock('2026-11-24T20:00:00Z');

  beforeAll(async () => {
    databaseUrl = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_customer_credit');
    db = createDb({ connectionString: databaseUrl });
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
    for (const [employee, name, role] of [
      [cashier, 'Sam', 'CASHIER'],
      [manager, 'Riley', 'MANAGER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id: employee,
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
    cashierSession = await session(cashier);
  });
  afterAll(async () => {
    await db.destroy();
  });

  // ---- fixtures ---------------------------------------------------------------------

  async function session(employeeId: string): Promise<string> {
    const sessionId = id();
    await db
      .insertInto('staff_sessions')
      .values({
        id: sessionId,
        location_id: location,
        employee_id: employeeId,
        device_id: deviceId,
        token_hash: createHash('sha256').update(sessionId).digest('hex'),
        created_at: clock.now(),
        last_seen_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 3_600_000),
        idle_timeout_seconds: 120,
        revoked_at: null,
        revoke_reason: null,
      })
      .execute();
    return sessionId;
  }

  async function customer(name = 'Dana R.'): Promise<string> {
    const customerId = id();
    await db
      .insertInto('customers')
      .values({ id: customerId, location_id: location, name })
      .execute();
    return customerId;
  }

  /**
   * Credit given by a manager, written by hand (giving credit is another store's work): the
   * approval it spent and the GRANT entry, as the ledger's own checks need them.
   */
  async function grant(customerId: string, cents: number): Promise<string> {
    const overrideId = id(),
      entryId = id();
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: location,
        approved_by_employee_id: manager,
        requested_by_session_id: cashierSession,
        device_id: deviceId,
        permission: 'CUSTOMER_CREDIT',
        reason: 'synthetic grant',
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 90_000),
        consumed_at: clock.now(),
        challenge: createHash('sha256').update(`grant ${entryId}`).digest('hex'),
      })
      .execute();
    await db
      .insertInto('customer_credit_entries')
      .values({
        id: entryId,
        location_id: location,
        customer_id: customerId,
        kind: 'GRANT',
        cents,
        order_id: null,
        payment_id: null,
        reason: 'burnt pizza',
        employee_id: cashier,
        approved_by_employee_id: manager,
        override_id: overrideId,
        device_id: deviceId,
        request_key: `grant:${entryId}`,
        created_at: clock.now(),
      })
      .execute();
    return entryId;
  }
  const onFile = (customerId: string) => creditBalance(db, location, customerId);
  const entries = (customerId: string) =>
    db
      .selectFrom('customer_credit_entries')
      .select(['kind', 'cents', 'order_id', 'payment_id', 'reason', 'request_key', 'override_id'])
      .where('customer_id', '=', customerId)
      .orderBy('seq')
      .execute();

  /** A sent order the hub priced at `totalCents`, for a customer from the file unless null. */
  async function order(
    totalCents: number,
    opts: {
      customerId?: string | null;
      type?: 'PICKUP' | 'DELIVERY';
      status?: OrderSnapshot['fulfillmentStatus'];
    } = {},
  ): Promise<string> {
    const orderId = id();
    const now = clock.now().toISOString();
    const type = opts.type ?? 'PICKUP';
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: opts.status ?? 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-24',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      ...(opts.customerId == null
        ? {}
        : {
            customer: {
              customerId: opts.customerId,
              customerVersion: 1,
              name: 'Dana R.',
              flags: [],
            },
          }),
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
    return orderId;
  }

  /** A manager's approval waiting to be spent; `over` makes it the wrong one. */
  async function approval(
    over: {
      permission?: string;
      sessionId?: string;
      rowChallenge?: string;
      expiresAt?: Date;
      consumedAt?: Date;
    } = {},
  ) {
    const overrideId = id();
    const challenge = createHash('sha256').update(`pay ${overrideId}`).digest('hex');
    await db
      .insertInto('manager_overrides')
      .values({
        id: overrideId,
        location_id: location,
        approved_by_employee_id: manager,
        requested_by_session_id: over.sessionId ?? cashierSession,
        device_id: deviceId,
        permission: over.permission ?? 'CUSTOMER_CREDIT',
        reason: 'customer credit',
        created_at: clock.now(),
        expires_at: over.expiresAt ?? new Date(clock.now().getTime() + 90_000),
        consumed_at: over.consumedAt ?? null,
        challenge: over.rowChallenge ?? challenge,
      })
      .execute();
    return { overrideId, sessionId: cashierSession, challenge };
  }
  const spentAt = async (overrideId: string) =>
    (
      await db
        .selectFrom('manager_overrides')
        .select('consumed_at')
        .where('id', '=', overrideId)
        .executeTakeFirstOrThrow()
    ).consumed_at;
  const context = async (key: string = id()) => ({
    actor,
    key,
    canRecord: true,
    approval: await approval(),
  });
  /** A manager at the terminal: holds REFUND (an undo needs it, or a PIN). */
  const asManager = (key: string = id()) => ({
    actor: { employeeId: manager, deviceId },
    key,
    canRecord: true,
    canRefund: true,
  });
  const pay = (
    request: Record<string, unknown>,
    ctx: Parameters<TenderStore['recordCustomerCredit']>[2],
    store: TenderStore = tenders,
  ) => store.recordCustomerCredit(location, request, ctx);

  const balance = async (kind: string) =>
    (await ledger.balances(location)).find((b) => b.kind === kind)?.balanceCents ?? 0;
  const status = async (orderId: string) => (await orders.get(orderId))?.paymentStatus;
  const rows = (orderId: string) =>
    db
      .selectFrom('payments')
      .select(['id', 'tender_type', 'amount_cents', 'reverses_payment_id'])
      .where('order_id', '=', orderId)
      .orderBy('order_revision')
      .execute();
  const paidSum = async (orderId: string) =>
    (await rows(orderId)).reduce((sum, r) => sum + r.amount_cents, 0);

  /** Every table a payment by credit, or its undo, writes: a refusal leaves each as it was. */
  async function written() {
    const count = async (table: string, where = sql`location_id = ${location}`) =>
      Number(
        (
          await sql<{
            n: string;
          }>`SELECT count(*)::text AS n FROM ${sql.table(table)} WHERE ${where}`.execute(db)
        ).rows[0]?.n,
      );
    return {
      payments: await count('payments'),
      commands: await count('money_commands'),
      journals: await count('journal_transactions'),
      postings: await count('journal_postings'),
      creditEntries: await count('customer_credit_entries'),
      events: await count('order_events'),
      revisions: await count(
        'order_revisions',
        sql`order_id IN (SELECT id FROM orders WHERE location_id = ${location})`,
      ),
      audits: await count('audit_logs'),
      outbox: await count('outbox_events'),
      drawerOpens: await count('drawer_opens'),
      approvalsSpent: await count(
        'manager_overrides',
        sql`location_id = ${location} AND consumed_at IS NOT NULL`,
      ),
    };
  }
  /** `run` is refused (as `match` when given) and nothing at all was written. */
  async function refused(run: () => Promise<unknown>, match?: Record<string, unknown>) {
    const before = await written();
    if (match === undefined) await expect(run()).rejects.toThrow();
    else await expect(run()).rejects.toMatchObject(match);
    expect(await written()).toEqual(before);
  }

  /** Moves an order on by hand (cancelling and completing are not this store's work). */
  async function move(orderId: string, to: 'CANCELLED' | 'COMPLETED', by = actor) {
    const current = await orders.get(orderId);
    if (!current) throw new Error('missing order');
    await orders.revise(orderId, current.revision, {
      snapshot: { ...current, revision: current.revision + 1, fulfillmentStatus: to },
      events: [
        to === 'CANCELLED'
          ? { type: 'OrderCancelled', reason: 'customer left' }
          : { type: 'OrderCompleted' },
      ],
      actor: by,
      occurredAt: clock.now(),
    });
    return current.revision + 1;
  }
  /**
   * What a customer's erasure does to one ledger entry (only the privacy store may delete
   * them): used to leave a payment by credit without the entry that says whose credit it was.
   */
  async function eraseEntry(
    customerId: string,
    where: { paymentId: string } | { entryId: string },
  ) {
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('cassidys.privacy_erasure', ${customerId}, true)`.execute(trx);
      await trx
        .deleteFrom('customer_credit_entries')
        .where((eb) =>
          'paymentId' in where
            ? eb('payment_id', '=', where.paymentId)
            : eb('id', '=', where.entryId),
        )
        .execute();
    });
  }
  /** This terminal gets a cash drawer on a network printer, so cash would open it. */
  async function giveTheTerminalADrawer() {
    const printer = id();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: `Receipt ${printer}`,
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
  }
  const waitingOnALock = (applicationName: string) => async () =>
    (
      await sql<{ waiting: boolean }>`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE application_name = ${applicationName}
        AND wait_event_type = 'Lock') AS waiting`.execute(db)
    ).rows[0]?.waiting;

  // ---- paying -------------------------------------------------------------------------

  it('the whole balance by credit: PAID (not COMPED), every row of the set written once, the file lower by the amount', async () => {
    const dana = await customer();
    await grant(dana, 5000);
    const orderId = await order(2402, { customerId: dana });
    const redeemed = await balance('CUSTOMER_CREDIT_REDEEMED'),
      clearing = await balance('ORDER_CLEARING'),
      card = await balance('EXTERNAL_CARD'),
      cash = await balance('REGISTER_CASH');
    const ctx = await context();
    const saved = await pay(
      { orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 },
      ctx,
    );
    expect(saved).toEqual({
      paymentId: expect.any(String) as string,
      orderId,
      orderRevision: 2,
      amountCents: 2402,
      remainingCents: 0,
      balanceCents: 2598,
    });
    // Whole cents as numbers, never the text PostgreSQL gives for a sum.
    expect(typeof saved.balanceCents).toBe('number');
    expect(Number.isSafeInteger(saved.balanceCents)).toBe(true);
    expect(await status(orderId)).toBe('PAID');
    expect((await orders.get(orderId))?.fulfillmentStatus).toBe('READY');

    // The payment row: no shift, nothing handed over, no change, no tip, no provider.
    const payment = await db
      .selectFrom('payments')
      .selectAll()
      .where('order_id', '=', orderId)
      .execute();
    expect(payment).toHaveLength(1);
    expect(payment[0]).toMatchObject({
      id: saved.paymentId,
      tender_type: 'CUSTOMER_CREDIT',
      state: 'CAPTURED',
      amount_cents: 2402,
      shift_id: null,
      tendered_cents: null,
      change_cents: null,
      tip_cents: 0,
      provider_account_id: null,
      provider_ref: null,
      provider_name: null,
      provider_environment: null,
      attempt_id: null,
      reverses_payment_id: null,
      order_revision: 2,
    });
    // The money command names the tender and the balance; never the approval.
    const command = await db
      .selectFrom('money_commands')
      .selectAll()
      .where('id', '=', payment[0]?.command_id ?? '')
      .executeTakeFirstOrThrow();
    expect(command).toMatchObject({ type: 'RECORD_TENDER', shift_id: null, actor_id: cashier });
    expect(command.request).toEqual({
      type: 'RECORD_TENDER',
      tender: 'CUSTOMER_CREDIT',
      orderId,
      expectedRevision: 1,
      amountCents: 2402,
      dueCents: 2402,
    });
    expect(command.result).toEqual(saved);
    // The journal: its own account and source, two lines; no card or cash account moves.
    const journal = await db
      .selectFrom('journal_transactions as j')
      .innerJoin('journal_postings as p', 'p.transaction_id', 'j.id')
      .innerJoin('money_accounts as a', 'a.id', 'p.account_id')
      .select(['j.source_type', 'j.source_id', 'a.kind', 'p.delta_cents'])
      .where('j.id', '=', payment[0]?.journal_id ?? '')
      .orderBy('p.position')
      .execute();
    expect(journal).toEqual([
      {
        source_type: 'CUSTOMER_CREDIT_RECORDED',
        source_id: saved.paymentId,
        kind: 'CUSTOMER_CREDIT_REDEEMED',
        delta_cents: 2402,
      },
      {
        source_type: 'CUSTOMER_CREDIT_RECORDED',
        source_id: saved.paymentId,
        kind: 'ORDER_CLEARING',
        delta_cents: -2402,
      },
    ]);
    expect((await balance('CUSTOMER_CREDIT_REDEEMED')) - redeemed).toBe(2402);
    expect((await balance('ORDER_CLEARING')) - clearing).toBe(-2402);
    expect(await balance('EXTERNAL_CARD')).toBe(card);
    expect(await balance('REGISTER_CASH')).toBe(cash);
    // The ledger: one USE entry for this payment row, minus the amount.
    expect(await entries(dana)).toEqual([
      expect.objectContaining({ kind: 'GRANT', cents: 5000 }),
      {
        kind: 'USE',
        cents: -2402,
        order_id: orderId,
        payment_id: saved.paymentId,
        reason: null,
        request_key: null,
        override_id: null,
      },
    ]);
    expect(await onFile(dana)).toBe(2598);
    // The order event, shaped as a recorded card payment.
    const events = await db
      .selectFrom('order_events')
      .select(['type', 'payload'])
      .where('order_id', '=', orderId)
      .where('revision', '=', 2)
      .execute();
    expect(events).toEqual([
      {
        type: 'OrderCustomerCreditRecorded',
        payload: {
          type: 'OrderCustomerCreditRecorded',
          paymentId: saved.paymentId,
          amountCents: 2402,
          capturedCents: 2402,
          totalCents: 2402,
        },
      },
    ]);
    // The outbox event the other tenders write.
    const outbox = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('location_id', '=', location)
      .where('event_type', '=', 'tender.recorded')
      .where(sql<string>`payload->>'paymentId'`, '=', saved.paymentId)
      .execute();
    expect(outbox).toEqual([
      {
        payload: {
          commandId: command.id,
          paymentId: saved.paymentId,
          orderId,
          orderRevision: 2,
        },
      },
    ]);
    // The approval is spent with it, and the audit log says who approved: ids and cents only.
    expect(await spentAt(ctx.approval.overrideId)).toEqual(clock.now());
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'device_id', 'target_type', 'reason', 'details'])
      .where('target_id', '=', saved.paymentId)
      .orderBy('action')
      .execute();
    const entry = await db
      .selectFrom('customer_credit_entries')
      .select('id')
      .where('payment_id', '=', saved.paymentId)
      .executeTakeFirstOrThrow();
    expect(audit).toEqual([
      {
        action: 'CUSTOMER_CREDIT_USED',
        actor_employee_id: cashier,
        device_id: deviceId,
        target_type: 'payment',
        reason: null,
        details: {
          orderId,
          customerId: dana,
          entryId: entry.id,
          amountCents: 2402,
          approvedBy: manager,
          overrideId: ctx.approval.overrideId,
        },
      },
      {
        action: 'MANAGER_OVERRIDE_USED',
        actor_employee_id: manager,
        device_id: deviceId,
        target_type: 'payment',
        reason: null,
        details: { overrideId: ctx.approval.overrideId, permission: 'CUSTOMER_CREDIT' },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain('Dana');
    expect(JSON.stringify(audit)).not.toContain('burnt');
  });

  it('a part by credit, then the rest by Cash: PARTIALLY_PAID, then PAID, the totals to the cent', async () => {
    // The spec's own example: a $21.89 pizza is $24.02 with tax; $12.00 credit leaves $12.02.
    const dana = await customer();
    await grant(dana, 1200);
    const orderId = await order(2402, { customerId: dana });
    const redeemed = await balance('CUSTOMER_CREDIT_REDEEMED'),
      cash = await balance('REGISTER_CASH'),
      clearing = await balance('ORDER_CLEARING');
    const part = await pay(
      { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 },
      await context(),
    );
    expect(part).toMatchObject({ orderRevision: 2, remainingCents: 1202, balanceCents: 0 });
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    const list = await tenders.forOrder(location, orderId);
    expect(list).toMatchObject({ dueCents: 1202, orderRevision: 2 });
    const rest = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 2,
        tender: 'CASH',
        amountCents: 1202,
        dueCents: 1202,
        tenderedCents: 2000,
      },
      { actor, key: id(), canRecord: true },
    );
    expect(rest).toMatchObject({ tender: 'CASH', changeCents: 798, remainingCents: 0 });
    expect(await status(orderId)).toBe('PAID');
    expect((await rows(orderId)).map((r) => [r.tender_type, r.amount_cents])).toEqual([
      ['CUSTOMER_CREDIT', 1200],
      ['CASH', 1202],
    ]);
    expect(await paidSum(orderId)).toBe(2402);
    expect((await balance('CUSTOMER_CREDIT_REDEEMED')) - redeemed).toBe(1200);
    expect((await balance('REGISTER_CASH')) - cash).toBe(1202);
    expect((await balance('ORDER_CLEARING')) - clearing).toBe(-2402);
    expect((await tenders.forOrder(location, orderId))?.dueCents).toBe(0);
  });

  it('a part by credit, then the rest by Credit; and credit as the second part after cash', async () => {
    const dana = await customer();
    await grant(dana, 3200);
    const orderId = await order(2402, { customerId: dana });
    const card = await balance('EXTERNAL_CARD'),
      redeemed = await balance('CUSTOMER_CREDIT_REDEEMED');
    await pay({ orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 }, await context());
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    // The rest as the whole balance still due, the way Credit is pressed without a split.
    await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1202 },
      { actor, key: id(), canRecord: true },
    );
    expect(await status(orderId)).toBe('PAID');
    expect((await balance('EXTERNAL_CARD')) - card).toBe(1202);
    expect((await balance('CUSTOMER_CREDIT_REDEEMED')) - redeemed).toBe(1200);
    expect(await paidSum(orderId)).toBe(2402);

    const second = await order(3000, { customerId: dana });
    await tenders.record(
      location,
      {
        orderId: second,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 3000,
        tenderedCents: 1000,
      },
      { actor, key: id(), canRecord: true },
    );
    const last = await pay(
      { orderId: second, expectedRevision: 2, amountCents: 2000, dueCents: 2000 },
      await context(),
    );
    expect(last).toMatchObject({ orderRevision: 3, remainingCents: 0, balanceCents: 0 });
    expect(await status(second)).toBe('PAID');
    const event = await db
      .selectFrom('order_events')
      .select('payload')
      .where('order_id', '=', second)
      .where('revision', '=', 3)
      .executeTakeFirstOrThrow();
    expect(event.payload).toMatchObject({ amountCents: 2000, capturedCents: 3000 });
  });

  it('credit that is all the customer has, and one cent', async () => {
    const dana = await customer();
    await grant(dana, 700);
    const orderId = await order(2402, { customerId: dana });
    const all = await pay(
      { orderId, expectedRevision: 1, amountCents: 700, dueCents: 2402 },
      await context(),
    );
    expect(all).toMatchObject({ remainingCents: 1702, balanceCents: 0 });
    expect(await onFile(dana)).toBe(0);
    // Nothing is left: one cent more is refused, and says the file is empty.
    const ctx = await context();
    await refused(
      () => pay({ orderId, expectedRevision: 2, amountCents: 1, dueCents: 1702 }, ctx),
      { kind: 'SHORT', balanceCents: 0 },
    );

    const erin = await customer('Erin');
    await grant(erin, 1);
    const cent = await order(2402, { customerId: erin });
    const one = await pay(
      { orderId: cent, expectedRevision: 1, amountCents: 1, dueCents: 2402 },
      await context(),
    );
    expect(one).toMatchObject({ amountCents: 1, remainingCents: 2401, balanceCents: 0 });
    expect(await status(cent)).toBe('PARTIALLY_PAID');
    expect(await paidSum(cent)).toBe(1);
  });

  // ---- refusals -----------------------------------------------------------------------

  it('refuses, with nothing written and the approval unspent: a wrong revision, a wrong balance, more than is due, an order that cannot be paid', async () => {
    const dana = await customer();
    await grant(dana, 5000);
    const orderId = await order(2402, { customerId: dana });
    const ask = async (
      over: Record<string, unknown>,
      match?: Record<string, unknown>,
      target = orderId,
    ) => {
      const ctx = await context();
      await refused(
        () =>
          pay(
            { orderId: target, expectedRevision: 1, amountCents: 2402, dueCents: 2402, ...over },
            ctx,
          ),
        match,
      );
      expect(await spentAt(ctx.approval.overrideId)).toBeNull();
    };
    await ask({ expectedRevision: 2 }, { kind: 'CONFLICT' });
    // Not the hub's own balance, below it or above it.
    await ask({ amountCents: 2401, dueCents: 2401 }, { kind: 'AMOUNT_MISMATCH' });
    await ask({ amountCents: 2403, dueCents: 2403 }, { kind: 'AMOUNT_MISMATCH' });
    await ask({ amountCents: 1000, dueCents: 2403 }, { kind: 'AMOUNT_MISMATCH' });
    // More than the balance the terminal itself named, nothing, a fraction, a missing balance.
    await ask({ amountCents: 2403 });
    await ask({ amountCents: 0 });
    await ask({ amountCents: 12.5 });
    await ask({ dueCents: undefined });
    await ask({ tender: 'CUSTOMER_CREDIT' });
    await ask({ orderId: id() }, { kind: 'NOT_FOUND' });
    for (const state of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const)
      await ask(
        {},
        { kind: 'ORDER_UNAVAILABLE' },
        await order(2402, { customerId: dana, status: state }),
      );
    // An order already paid another way.
    const paid = await order(2402, { customerId: dana });
    await tenders.record(
      location,
      { orderId: paid, expectedRevision: 1, tender: 'CREDIT', amountCents: 2402 },
      { actor, key: id(), canRecord: true },
    );
    await ask({ expectedRevision: 2 }, { kind: 'ORDER_UNAVAILABLE' }, paid);
    // Without the payment permission.
    const ctx = await context();
    await refused(
      () =>
        pay(
          { orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 },
          { ...ctx, canRecord: false },
        ),
      { kind: 'FORBIDDEN' },
    );
    // The order and the file are as they were, and the payment still works afterwards.
    expect(await status(orderId)).toBe('UNPAID');
    expect(await onFile(dana)).toBe(5000);
    await pay({ orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 }, ctx);
    expect(await status(orderId)).toBe('PAID');
  });

  it('refuses an order with no customer from the file', async () => {
    const orderId = await order(2402, { customerId: null });
    const ctx = await context();
    const request = { orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 };
    await refused(() => pay(request, ctx), { kind: 'NEEDS_CUSTOMER' });
    await expect(pay(request, ctx)).rejects.toBeInstanceOf(CreditPaymentError);
    expect(await spentAt(ctx.approval.overrideId)).toBeNull();
    expect(await status(orderId)).toBe('UNPAID');
  });

  it('refuses more than the file holds, and says what is there', async () => {
    const dana = await customer();
    await grant(dana, 1199);
    const orderId = await order(2402, { customerId: dana });
    const ctx = await context();
    await refused(
      () => pay({ orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 }, ctx),
      { kind: 'SHORT', balanceCents: 1199 },
    );
    expect(await spentAt(ctx.approval.overrideId)).toBeNull();
    // A customer who was never given credit: zero, not an error.
    const erin = await customer('Erin');
    const other = await order(500, { customerId: erin });
    await refused(
      () => pay({ orderId: other, expectedRevision: 1, amountCents: 1, dueCents: 500 }, ctx),
      { kind: 'SHORT', balanceCents: 0 },
    );
    // Exactly what is there is fine.
    await pay({ orderId, expectedRevision: 1, amountCents: 1199, dueCents: 2402 }, ctx);
    expect(await onFile(dana)).toBe(0);
  });

  it('refuses beside a card payment the hub itself is running', async () => {
    const dana = await customer();
    await grant(dana, 6000);
    const orderId = await order(6000, { customerId: dana });
    await new PaymentAttemptStore(db, clock, systemIdGen).reserve(
      location,
      {
        attemptId: id(),
        orderId,
        expectedRevision: 1,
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
      { actor, key: id(), canCollect: true },
    );
    const ctx = await context();
    await refused(
      () => pay({ orderId, expectedRevision: 1, amountCents: 1000, dueCents: 6000 }, ctx),
      { kind: 'CARD_PAYMENT_OPEN' },
    );
    expect(await spentAt(ctx.approval.overrideId)).toBeNull();
  });

  it("refuses a second customer's credit on an order that already used another's", async () => {
    const dana = await customer(),
      erin = await customer('Erin');
    await grant(dana, 1000);
    await grant(erin, 1000);
    const orderId = await order(2000, { customerId: dana });
    const first = await pay(
      { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 2000 },
      await context(),
    );
    await tenders.undo(
      location,
      { paymentId: first.paymentId, orderId, expectedRevision: 2, reason: 'NOT_PAID' },
      asManager(),
    );
    // The order's customer is changed (by hand: the order service owns that rule).
    const current = await orders.get(orderId);
    if (!current) throw new Error('missing order');
    await orders.revise(orderId, 3, {
      snapshot: {
        ...current,
        revision: 4,
        customer: { customerId: erin, customerVersion: 1, name: 'Erin', flags: [] },
      },
      events: [],
      actor,
      occurredAt: clock.now(),
    });
    const ctx = await context();
    await refused(
      () => pay({ orderId, expectedRevision: 4, amountCents: 1000, dueCents: 2000 }, ctx),
      { kind: 'OTHER_CUSTOMER' },
    );
    expect(await onFile(erin)).toBe(1000);
    expect(await onFile(dana)).toBe(1000);
  });

  // ---- the manager's PIN --------------------------------------------------------------

  it('spends an approval of exactly this payment, once; any other approval is refused and nothing is written', async () => {
    const dana = await customer();
    await grant(dana, 5000);
    const orderId = await order(2402, { customerId: dana });
    const request = { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 };
    const managerSession = await session(manager);
    const wrong: [string, Awaited<ReturnType<typeof approval>>][] = [
      ['of another permission', await approval({ permission: 'REFUND' })],
      [
        'of another amount (another challenge)',
        await approval({ rowChallenge: createHash('sha256').update('other amount').digest('hex') }),
      ],
      ['asked from another session', await approval({ sessionId: managerSession })],
      ['expired', await approval({ expiresAt: clock.now() })],
      ['already spent', await approval({ consumedAt: clock.now() })],
      ['unknown', { overrideId: id(), sessionId: cashierSession, challenge: 'a'.repeat(64) }],
    ];
    for (const [what, bad] of wrong) {
      const before = await written();
      await expect(
        pay(request, { actor, key: id(), canRecord: true, approval: bad }),
        what,
      ).rejects.toMatchObject({ kind: 'APPROVAL_SPENT' });
      expect(await written(), what).toEqual(before);
    }
    // No approval at all never reaches a write (the route answers 403 before it gets here).
    await refused(
      () =>
        pay(request, { actor, key: id(), canRecord: true } as unknown as Parameters<typeof pay>[1]),
      { kind: 'FORBIDDEN' },
    );
    expect(await status(orderId)).toBe('UNPAID');
    expect(await onFile(dana)).toBe(5000);
    // The right one records the payment and is spent with it.
    const good = await approval();
    const saved = await pay(request, { actor, key: id(), canRecord: true, approval: good });
    expect(await spentAt(good.overrideId)).toEqual(clock.now());
    expect(saved.remainingCents).toBe(1202);
    // The same approval for the next part: spent, nothing written.
    await refused(
      () =>
        pay(
          { orderId, expectedRevision: 2, amountCents: 1202, dueCents: 1202 },
          { actor, key: id(), canRecord: true, approval: good },
        ),
      { kind: 'APPROVAL_SPENT' },
    );
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
  });

  it('checks the order, the customer and the balance before the approval: nobody approves what would be refused', async () => {
    const dana = await customer();
    await grant(dana, 1000);
    const orderId = await order(2402, { customerId: dana });
    const nobody = await order(2402, { customerId: null });
    // An approval that can never be spent: were it looked at first, every answer below
    // would be about the approval.
    const unusable = () => ({
      actor,
      key: id(),
      canRecord: true,
      approval: { overrideId: id(), sessionId: cashierSession, challenge: 'b'.repeat(64) },
    });
    const good = { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 2402 };
    await refused(() => pay({ ...good, amountCents: 1001 }, unusable()), {
      kind: 'SHORT',
      balanceCents: 1000,
    });
    await refused(() => pay({ ...good, orderId: nobody }, unusable()), { kind: 'NEEDS_CUSTOMER' });
    await refused(() => pay({ ...good, expectedRevision: 2 }, unusable()), { kind: 'CONFLICT' });
    await refused(() => pay({ ...good, dueCents: 2000 }, unusable()), {
      kind: 'AMOUNT_MISMATCH',
    });
    // Only a payment that would be recorded gets as far as the approval.
    await refused(() => pay(good, unusable()), { kind: 'APPROVAL_SPENT' });

    // The read-only check the route runs before it asks for a PIN gives the same answers,
    // and writes nothing.
    const check = (request: Record<string, unknown>) =>
      tenders.customerCreditCheck(location, request, { actor, key: id(), canRecord: true });
    await refused(() => check({ ...good, amountCents: 1001 }), {
      kind: 'SHORT',
      balanceCents: 1000,
    });
    await refused(() => check({ ...good, orderId: nobody }), { kind: 'NEEDS_CUSTOMER' });
    await refused(() => check({ ...good, expectedRevision: 2 }), { kind: 'CONFLICT' });
    await refused(() => check({ ...good, dueCents: 2000 }), { kind: 'AMOUNT_MISMATCH' });
    await refused(() => check({ ...good, orderId: id() }), { kind: 'NOT_FOUND' });
    await refused(
      () => tenders.customerCreditCheck(location, good, { actor, key: id(), canRecord: false }),
      { kind: 'FORBIDDEN' },
    );
    const before = await written();
    expect(await check(good)).toEqual({ balanceCents: 1000 });
    expect(await written()).toEqual(before);
  });

  // ---- one press, one payment ---------------------------------------------------------

  it('the same key again answers the same and writes nothing; the key with other content is refused', async () => {
    const dana = await customer();
    await grant(dana, 5000);
    const orderId = await order(2402, { customerId: dana });
    const request = { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 };
    const key = id();
    const ctx = await context(key);
    const saved = await pay(request, ctx);
    const before = await written();
    // A lost reply: the approval is long spent, the answer is the saved one.
    expect(await pay(request, ctx)).toEqual(saved);
    // The same press with a fresh approval spends nothing either.
    const fresh = await approval();
    expect(await pay(request, { ...ctx, approval: fresh })).toEqual(saved);
    expect(await spentAt(fresh.overrideId)).toBeNull();
    expect(await written()).toEqual(before);
    expect(await onFile(dana)).toBe(3800);
    // The key for something else, or from somebody else, gets nobody's record.
    await refused(() => pay({ ...request, amountCents: 100 }, { ...ctx, approval: fresh }), {
      kind: 'KEY_REUSED',
    });
    await refused(
      () => pay(request, { ...ctx, actor: { employeeId: manager, deviceId }, approval: fresh }),
      { kind: 'KEY_REUSED' },
    );
    // A Cash or Credit record under that key is refused too, and the reverse.
    await refused(
      () =>
        tenders.record(
          location,
          { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1202 },
          { actor, key, canRecord: true },
        ),
      { kind: 'KEY_REUSED' },
    );
    // The read-only check answers a press already recorded with its saved answer.
    expect(
      await tenders.customerCreditCheck(location, request, { actor, key, canRecord: true }),
    ).toEqual({ recorded: saved });
    expect(await rows(orderId)).toHaveLength(1);
  });

  // ---- two terminals ------------------------------------------------------------------

  it('two terminals paying two orders of one customer with the same credit at the same moment: one is recorded, the other is short, the file ends at zero', async () => {
    const first = createDb({ connectionString: databaseUrl, max: 1 }),
      second = createDb({ connectionString: databaseUrl, max: 1 });
    try {
      const stores = [
        new TenderStore(first, clock, systemIdGen),
        new TenderStore(second, clock, systemIdGen),
      ] as const;
      for (let round = 0; round < 4; round += 1) {
        const dana = await customer();
        await grant(dana, 2000);
        const orderIds = [
          await order(2000, { customerId: dana }),
          await order(2000, { customerId: dana }),
        ] as const;
        const contexts = [await context(), await context()] as const;
        const outcomes = await Promise.all(
          ([0, 1] as const).map((i) =>
            pay(
              { orderId: orderIds[i], expectedRevision: 1, amountCents: 2000, dueCents: 2000 },
              contexts[i],
              stores[i],
            ).then(
              () => 'recorded',
              (e: unknown) =>
                e instanceof CreditPaymentError ? `${e.kind} ${String(e.balanceCents)}` : 'error',
            ),
          ),
        );
        expect([...outcomes].sort(), `round ${String(round)}`).toEqual(['SHORT 0', 'recorded']);
        expect(await onFile(dana)).toBe(0);
        const won = outcomes.indexOf('recorded') as 0 | 1,
          lost = won === 0 ? 1 : 0;
        expect(await status(orderIds[won])).toBe('PAID');
        expect(await status(orderIds[lost])).toBe('UNPAID');
        expect(await rows(orderIds[lost])).toEqual([]);
        expect(await spentAt(contexts[won].approval.overrideId)).not.toBeNull();
        expect(await spentAt(contexts[lost].approval.overrideId)).toBeNull();
        expect((await entries(dana)).map((e) => [e.kind, e.cents])).toEqual([
          ['GRANT', 2000],
          ['USE', -2000],
        ]);
      }
    } finally {
      await first.destroy();
      await second.destroy();
    }
  });

  it("reads the balance under the customer's row lock: a removal in flight on another connection is waited for", async () => {
    const dana = await customer();
    await grant(dana, 1500);
    const orderId = await order(1500, { customerId: dana });
    const applicationName = `credit-lock-${id()}`;
    const payerDb = createDb({ connectionString: databaseUrl, applicationName, max: 1 });
    const payer = new TenderStore(payerDb, clock, systemIdGen);
    let payment: ReturnType<TenderStore['recordCustomerCredit']> | undefined;
    try {
      await db.transaction().execute(async (trx) => {
        // Bound a regression's failure: neither side can hang the suite.
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        // A manager takes the credit off the file (written by hand, as a removal is): the
        // ledger's own rule holds the customer's row until this transaction ends.
        const overrideId = id();
        await trx
          .insertInto('manager_overrides')
          .values({
            id: overrideId,
            location_id: location,
            approved_by_employee_id: manager,
            requested_by_session_id: cashierSession,
            device_id: deviceId,
            permission: 'CUSTOMER_CREDIT',
            reason: 'synthetic removal',
            created_at: clock.now(),
            expires_at: new Date(clock.now().getTime() + 90_000),
            consumed_at: clock.now(),
            challenge: 'c'.repeat(64),
          })
          .execute();
        await trx
          .insertInto('customer_credit_entries')
          .values({
            id: id(),
            location_id: location,
            customer_id: dana,
            kind: 'REMOVE',
            cents: -1500,
            order_id: null,
            payment_id: null,
            reason: 'given twice',
            employee_id: cashier,
            approved_by_employee_id: manager,
            override_id: overrideId,
            device_id: deviceId,
            request_key: `remove:${overrideId}`,
            created_at: clock.now(),
          })
          .execute();
        // The payment names an approval that can never be spent: if it read the balance
        // without waiting, it would see $15.00, go on to the approval and answer about that.
        payment = payer.recordCustomerCredit(
          location,
          { orderId, expectedRevision: 1, amountCents: 1500, dueCents: 1500 },
          {
            actor,
            key: id(),
            canRecord: true,
            approval: { overrideId: id(), sessionId: cashierSession, challenge: 'd'.repeat(64) },
          },
        );
        void payment.catch(() => undefined);
        await expect.poll(waitingOnALock(applicationName), { timeout: 3000 }).toBe(true);
      });
      await expect(payment).rejects.toMatchObject({ kind: 'SHORT', balanceCents: 0 });
      expect(await rows(orderId)).toEqual([]);
      expect(await onFile(dana)).toBe(0);
    } finally {
      await payment?.catch(() => undefined);
      await payerDb.destroy();
    }
  });

  it('a race lost at the ledger itself is still "short", never an error, with nothing saved', async () => {
    const dana = await customer();
    const granted = await grant(dana, 1500);
    const orderId = await order(1500, { customerId: dana });
    const applicationName = `credit-backstop-${id()}`;
    const payerDb = createDb({ connectionString: databaseUrl, applicationName, max: 1 });
    const payer = new TenderStore(payerDb, clock, systemIdGen);
    const ctx = await context();
    let payment: ReturnType<TenderStore['recordCustomerCredit']> | undefined;
    const before = await written();
    try {
      await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        // Hold the approval's row: the payment stops after its balance check, before any write.
        await trx
          .selectFrom('manager_overrides')
          .select('id')
          .where('id', '=', ctx.approval.overrideId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        payment = payer.recordCustomerCredit(
          location,
          { orderId, expectedRevision: 1, amountCents: 1500, dueCents: 1500 },
          ctx,
        );
        void payment.catch(() => undefined);
        await expect.poll(waitingOnALock(applicationName), { timeout: 3000 }).toBe(true);
        // Meanwhile the credit leaves the file by the one path that takes no customer lock
        // (the erasure's delete): the balance the payment read is now wrong.
        await sql`SELECT set_config('cassidys.privacy_erasure', ${dana}, true)`.execute(trx);
        await trx.deleteFrom('customer_credit_entries').where('id', '=', granted).execute();
      });
      // The ledger's own rule refuses the entry at the insert; the terminal is told the file
      // is short, with what is there now.
      await expect(payment).rejects.toMatchObject({ kind: 'SHORT', balanceCents: 0 });
      await expect(payment).rejects.toBeInstanceOf(CreditPaymentError);
      expect(await written()).toEqual({ ...before, creditEntries: before.creditEntries - 1 });
      expect(await spentAt(ctx.approval.overrideId)).toBeNull();
      expect(await status(orderId)).toBe('UNPAID');
    } finally {
      await payment?.catch(() => undefined);
      await payerDb.destroy();
    }
  });

  // ---- the database alone ---------------------------------------------------------------

  interface WrongEntry {
    cents?: number;
    orderId?: string;
    customerId?: string;
    kind?: 'RETURN';
  }
  /**
   * The store's own transaction written by hand with one thing wrong at a time: what the
   * database refuses when code forgets a rule (or someone writes SQL). `withoutLedgerRules`
   * switches the ledger's own insert rule off for that transaction, to show the payment's
   * check stands by itself.
   */
  async function forge(
    orderId: string,
    customerId: string,
    wrong: {
      entry?: 'NONE' | WrongEntry;
      withoutLedgerRules?: boolean;
      account?: 'EXTERNAL_CARD' | 'REGISTER_CASH';
      source?: 'EXTERNAL_CARD_RECORDED';
      event?: 'OrderExternalCardRecorded';
      commandTender?: string;
      amountCents?: number;
      dueCents?: number | null;
    } = {},
  ) {
    await db.transaction().execute(async (trx) => {
      if (wrong.withoutLedgerRules === true)
        await sql`ALTER TABLE customer_credit_entries DISABLE TRIGGER customer_credit_entries_rules`.execute(
          trx,
        );
      const row = await trx
        .selectFrom('orders as o')
        .innerJoin('order_revisions as r', (j) =>
          j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
        )
        .select('r.snapshot')
        .where('o.id', '=', orderId)
        .forUpdate('o')
        .executeTakeFirstOrThrow();
      const current = OrderSnapshotSchema.parse(row.snapshot);
      if (!current.quote.ok) throw new Error('unpriced fixture');
      const total = current.quote.totalCents;
      const amount = wrong.amountCents ?? total;
      const paymentId = id(),
        commandId = id(),
        key = `forged:${id()}`,
        now = clock.now();
      const journal = await ledger.postInTransaction(
        trx,
        location,
        {
          sourceType: wrong.source ?? 'CUSTOMER_CREDIT_RECORDED',
          sourceId: paymentId,
          reason: 'forged',
          postings: [
            { account: { kind: wrong.account ?? 'CUSTOMER_CREDIT_REDEEMED' }, deltaCents: amount },
            { account: { kind: 'ORDER_CLEARING' }, deltaCents: -amount },
          ],
        },
        { actor, key },
      );
      await trx
        .insertInto('payments')
        .values({
          id: paymentId,
          location_id: location,
          order_id: orderId,
          shift_id: null,
          command_id: commandId,
          journal_id: journal.transactionId,
          tender_type: 'CUSTOMER_CREDIT',
          state: 'CAPTURED',
          amount_cents: amount,
          tip_cents: 0,
          tendered_cents: null,
          change_cents: null,
          provider_account_id: null,
          provider_ref: null,
          provider_name: null,
          provider_environment: null,
          attempt_id: null,
          order_revision: current.revision + 1,
          captured_at: now,
        })
        .execute();
      if (wrong.entry !== 'NONE') {
        const entry = wrong.entry ?? {};
        const returns = entry.kind === 'RETURN';
        await trx
          .insertInto('customer_credit_entries')
          .values({
            id: id(),
            location_id: location,
            customer_id: entry.customerId ?? customerId,
            kind: entry.kind ?? 'USE',
            cents: returns ? amount : -(entry.cents ?? amount),
            order_id: entry.orderId ?? orderId,
            payment_id: paymentId,
            reason: null,
            employee_id: null,
            approved_by_employee_id: null,
            override_id: null,
            device_id: null,
            request_key: null,
            created_at: now,
          })
          .execute();
      }
      await orders.reviseInTransaction(trx, orderId, current.revision, {
        snapshot: {
          ...current,
          revision: current.revision + 1,
          paymentStatus: amount === total ? 'PAID' : 'PARTIALLY_PAID',
          updatedAt: now.toISOString(),
        },
        events: [
          {
            type: wrong.event ?? 'OrderCustomerCreditRecorded',
            paymentId,
            amountCents: amount,
            capturedCents: amount,
            totalCents: total,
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
          command_key: key,
          command_hash: 'f'.repeat(64),
          type: 'RECORD_TENDER',
          request: JSON.stringify({
            type: 'RECORD_TENDER',
            orderId,
            expectedRevision: current.revision,
            tender: wrong.commandTender ?? 'CUSTOMER_CREDIT',
            amountCents: amount,
            ...(wrong.dueCents === null ? {} : { dueCents: wrong.dueCents ?? total }),
          }),
          result: '{}',
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      if (wrong.withoutLedgerRules === true)
        await sql`ALTER TABLE customer_credit_entries ENABLE TRIGGER customer_credit_entries_rules`.execute(
          trx,
        );
    });
  }

  it('the database alone refuses a payment row by customer credit without its ledger entry, or with the wrong one, or posted as a card', async () => {
    const dana = await customer(),
      erin = await customer('Erin');
    await grant(dana, 50_000);
    await grant(erin, 50_000);
    // The hand-written transaction is accepted when nothing is wrong with it...
    const fine = await order(2500, { customerId: dana });
    await forge(fine, dana);
    expect(await status(fine)).toBe('PAID');
    expect(await onFile(dana)).toBe(47_500);
    // ...so each refusal below is the rule named, not a broken fixture.
    const no = async (wrong: Parameters<typeof forge>[2], message: RegExp) => {
      const orderId = await order(2500, { customerId: dana });
      const before = await written();
      await expect(forge(orderId, dana, wrong), String(message)).rejects.toThrow(message);
      expect(await written(), String(message)).toEqual(before);
      expect(await status(orderId)).toBe('UNPAID');
    };
    const needsEntry = /needs its ledger entry for the customer of its order/;
    await no({ entry: 'NONE' }, needsEntry);
    // The ledger's own rule already refuses an entry that does not mirror its payment...
    await no({ entry: { cents: 2499 } }, /must match its payment/);
    await no({ entry: { orderId: fine } }, /must match its payment/);
    // ...and with that rule switched off, the payment's own check refuses each by itself.
    await no({ entry: { cents: 2499 }, withoutLedgerRules: true }, needsEntry);
    await no({ entry: { orderId: fine }, withoutLedgerRules: true }, needsEntry);
    await no({ entry: { kind: 'RETURN' }, withoutLedgerRules: true }, needsEntry);
    // Another customer's credit: only the payment's check knows whose order it is.
    await no({ entry: { customerId: erin } }, needsEntry);
    await no({ entry: { customerId: erin }, withoutLedgerRules: true }, needsEntry);
    // Posted, sourced, evented or commanded as a card (or as cash).
    await no({ account: 'EXTERNAL_CARD' }, /match its journal/);
    await no({ account: 'REGISTER_CASH' }, /match its journal/);
    await no({ source: 'EXTERNAL_CARD_RECORDED' }, /match its journal/);
    await no({ event: 'OrderExternalCardRecorded' }, /matching payment event/);
    await no({ commandTender: 'CREDIT' }, /match its command/);
    // The whole-or-named-part rule applies as to any recorded payment.
    await no({ amountCents: 2499, dueCents: null }, /whole balance/);
    await no({ amountCents: 2499, dueCents: 2000 }, /name the balance due/);
    // An order with no customer: there is no file the credit could have come from.
    const nobody = await order(2500, { customerId: null });
    await expect(forge(nobody, dana)).rejects.toThrow(needsEntry);
    expect(await status(nobody)).toBe('UNPAID');
    // A cancelled or completed order takes no payment of any kind.
    for (const state of ['CANCELLED', 'COMPLETED'] as const) {
      const closed = await order(2500, { customerId: dana, status: state });
      await expect(forge(closed, dana), state).rejects.toThrow(/matching payment event/);
    }
    expect(await onFile(dana)).toBe(47_500);
    expect(await onFile(erin)).toBe(50_000);
  });

  /** An undo of a payment by credit written by hand, with one thing wrong at a time. */
  async function forgeUndo(
    orderId: string,
    paymentId: string,
    customerId: string,
    wrong: {
      entry?: 'NONE' | { cents?: number; customerId?: string };
      withoutLedgerRules?: boolean;
      account?: 'EXTERNAL_CARD' | 'REGISTER_CASH';
    } = {},
  ) {
    await db.transaction().execute(async (trx) => {
      if (wrong.withoutLedgerRules === true)
        await sql`ALTER TABLE customer_credit_entries DISABLE TRIGGER customer_credit_entries_rules`.execute(
          trx,
        );
      const row = await trx
        .selectFrom('orders as o')
        .innerJoin('order_revisions as r', (j) =>
          j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
        )
        .select('r.snapshot')
        .where('o.id', '=', orderId)
        .forUpdate('o')
        .executeTakeFirstOrThrow();
      const current = OrderSnapshotSchema.parse(row.snapshot);
      if (!current.quote.ok) throw new Error('unpriced fixture');
      const payment = await trx
        .selectFrom('payments')
        .select('amount_cents')
        .where('id', '=', paymentId)
        .executeTakeFirstOrThrow();
      const amount = payment.amount_cents;
      const reversalId = id(),
        commandId = id(),
        key = `forged-undo:${id()}`,
        now = clock.now();
      const journal = await ledger.postInTransaction(
        trx,
        location,
        {
          sourceType: 'TENDER_REVERSED',
          sourceId: reversalId,
          reason: 'forged undo',
          postings: [
            {
              account: { kind: wrong.account ?? 'CUSTOMER_CREDIT_REDEEMED' },
              deltaCents: -amount,
            },
            { account: { kind: 'ORDER_CLEARING' }, deltaCents: amount },
          ],
        },
        { actor, key },
      );
      await trx
        .insertInto('payments')
        .values({
          id: reversalId,
          location_id: location,
          order_id: orderId,
          shift_id: null,
          command_id: commandId,
          journal_id: journal.transactionId,
          tender_type: 'CUSTOMER_CREDIT',
          state: 'CAPTURED',
          amount_cents: -amount,
          tip_cents: 0,
          tendered_cents: null,
          change_cents: null,
          provider_account_id: null,
          provider_ref: null,
          provider_name: null,
          provider_environment: null,
          attempt_id: null,
          reverses_payment_id: paymentId,
          order_revision: current.revision + 1,
          captured_at: now,
        })
        .execute();
      if (wrong.entry !== 'NONE')
        await trx
          .insertInto('customer_credit_entries')
          .values({
            id: id(),
            location_id: location,
            customer_id: wrong.entry?.customerId ?? customerId,
            kind: 'RETURN',
            cents: wrong.entry?.cents ?? amount,
            order_id: orderId,
            payment_id: reversalId,
            reason: null,
            employee_id: null,
            approved_by_employee_id: null,
            override_id: null,
            device_id: null,
            request_key: null,
            created_at: now,
          })
          .execute();
      await orders.reviseInTransaction(trx, orderId, current.revision, {
        snapshot: {
          ...current,
          revision: current.revision + 1,
          paymentStatus: 'UNPAID',
          updatedAt: now.toISOString(),
        },
        events: [
          {
            type: 'OrderPaymentReversed',
            paymentId,
            reversalId,
            amountCents: amount,
            capturedCents: 0,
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
          command_key: key,
          command_hash: 'e'.repeat(64),
          type: 'REVERSE_TENDER',
          request: JSON.stringify({
            type: 'REVERSE_TENDER',
            paymentId,
            orderId,
            expectedRevision: current.revision,
            reason: 'NOT_PAID',
          }),
          result: '{}',
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: id(),
          location_id: location,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'TENDER_UNDONE',
          target_type: 'payment',
          target_id: paymentId,
          reason: 'NOT_PAID',
          details: JSON.stringify({ reversalId }),
          request_id: null,
        })
        .execute();
      if (wrong.withoutLedgerRules === true)
        await sql`ALTER TABLE customer_credit_entries ENABLE TRIGGER customer_credit_entries_rules`.execute(
          trx,
        );
    });
  }

  it('the database alone refuses an undo of a payment by credit without the entry that puts the credit back, or posted to the card account', async () => {
    const dana = await customer(),
      erin = await customer('Erin');
    await grant(dana, 10_000);
    await grant(erin, 10_000);
    const paidOrder = async () => {
      const orderId = await order(2500, { customerId: dana });
      const saved = await pay(
        { orderId, expectedRevision: 1, amountCents: 2500, dueCents: 2500 },
        await context(),
      );
      return { orderId, paymentId: saved.paymentId };
    };
    // Accepted when right: the credit is back and the order owes again.
    const fine = await paidOrder();
    expect(await onFile(dana)).toBe(7500);
    await forgeUndo(fine.orderId, fine.paymentId, dana);
    expect(await onFile(dana)).toBe(10_000);
    expect(await status(fine.orderId)).toBe('UNPAID');

    const f = await paidOrder();
    const no = async (wrong: Parameters<typeof forgeUndo>[3], message: RegExp) => {
      const before = await written();
      await expect(forgeUndo(f.orderId, f.paymentId, dana, wrong), String(message)).rejects.toThrow(
        message,
      );
      expect(await written(), String(message)).toEqual(before);
      expect(await status(f.orderId)).toBe('PAID');
    };
    const needsReturn = /needs its ledger entry that puts the credit back/;
    await no({ entry: 'NONE' }, needsReturn);
    await no({ account: 'EXTERNAL_CARD' }, /An undo must match its journal/);
    await no({ account: 'REGISTER_CASH' }, /An undo must match its journal/);
    // The ledger's own rules refuse a return that does not mirror the reversal row, or that
    // goes to another customer's file...
    await no({ entry: { cents: 2499 } }, /must match its payment/);
    await no({ entry: { customerId: erin } }, /credit of one customer only/);
    // ...and with them switched off, the undo's own check refuses each by itself.
    await no({ entry: { cents: 2499 }, withoutLedgerRules: true }, needsReturn);
    await no({ entry: { customerId: erin }, withoutLedgerRules: true }, needsReturn);
    expect(await onFile(dana)).toBe(7500);
    expect(await onFile(erin)).toBe(10_000);
  });

  // ---- taking it back: undo -----------------------------------------------------------

  it('an undo: the reversal set, the RETURN entry, the credit on the file again, the order owing again; twice is refused', async () => {
    const dana = await customer();
    await grant(dana, 3000);
    const orderId = await order(2402, { customerId: dana });
    const redeemed = await balance('CUSTOMER_CREDIT_REDEEMED'),
      card = await balance('EXTERNAL_CARD'),
      cash = await balance('REGISTER_CASH');
    const saved = await pay(
      { orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 },
      await context(),
    );
    expect(await onFile(dana)).toBe(598);
    const key = id();
    const request = {
      paymentId: saved.paymentId,
      orderId,
      expectedRevision: 2,
      reason: 'NOT_PAID',
    };
    const opened = (await written()).drawerOpens;
    const undone = await tenders.undo(location, request, asManager(key));
    expect(undone).toEqual({
      reversalId: expect.any(String) as string,
      paymentId: saved.paymentId,
      orderId,
      orderRevision: 3,
      tender: 'CUSTOMER_CREDIT',
      amountCents: 2402,
    });
    expect(await status(orderId)).toBe('UNPAID');
    expect(await onFile(dana)).toBe(3000);
    expect(await rows(orderId)).toEqual([
      {
        id: saved.paymentId,
        tender_type: 'CUSTOMER_CREDIT',
        amount_cents: 2402,
        reverses_payment_id: null,
      },
      {
        id: undone.reversalId,
        tender_type: 'CUSTOMER_CREDIT',
        amount_cents: -2402,
        reverses_payment_id: saved.paymentId,
      },
    ]);
    // The journal comes off the credit account, never the card's or the register's.
    const journal = await db
      .selectFrom('payments as r')
      .innerJoin('journal_transactions as j', 'j.id', 'r.journal_id')
      .innerJoin('journal_postings as p', 'p.transaction_id', 'j.id')
      .innerJoin('money_accounts as a', 'a.id', 'p.account_id')
      .select(['j.source_type', 'a.kind', 'p.delta_cents'])
      .where('r.id', '=', undone.reversalId)
      .orderBy('p.position')
      .execute();
    expect(journal).toEqual([
      { source_type: 'TENDER_REVERSED', kind: 'CUSTOMER_CREDIT_REDEEMED', delta_cents: -2402 },
      { source_type: 'TENDER_REVERSED', kind: 'ORDER_CLEARING', delta_cents: 2402 },
    ]);
    expect(await balance('CUSTOMER_CREDIT_REDEEMED')).toBe(redeemed);
    expect(await balance('EXTERNAL_CARD')).toBe(card);
    expect(await balance('REGISTER_CASH')).toBe(cash);
    // The ledger: the RETURN entry is for the reversal row, plus the amount.
    expect((await entries(dana)).map((e) => [e.kind, e.cents, e.order_id, e.payment_id])).toEqual([
      ['GRANT', 3000, null, null],
      ['USE', -2402, orderId, saved.paymentId],
      ['RETURN', 2402, orderId, undone.reversalId],
    ]);
    // Who took it back, and what kind it was.
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason', 'details'])
      .where('action', '=', 'TENDER_UNDONE')
      .where('target_id', '=', saved.paymentId)
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_employee_id: manager,
      reason: 'NOT_PAID',
      details: { tender: 'CUSTOMER_CREDIT', amountCents: 2402, reversalId: undone.reversalId },
    });
    expect((await written()).drawerOpens).toBe(opened);
    // The same press again: the same answer, nothing more written.
    const before = await written();
    expect(await tenders.undo(location, request, asManager(key))).toEqual(undone);
    expect(await written()).toEqual(before);
    // A second undo of the same payment is refused.
    await refused(() => tenders.undo(location, { ...request, expectedRevision: 3 }, asManager()), {
      kind: 'ALREADY_UNDONE',
    });
    expect(await onFile(dana)).toBe(3000);
    // The list shows it undone; the order can be paid again, by credit again.
    const again = await pay(
      { orderId, expectedRevision: 3, amountCents: 2402, dueCents: 2402 },
      await context(),
    );
    expect(again.balanceCents).toBe(598);
    expect(await status(orderId)).toBe('PAID');
    const list = await tenders.forOrder(location, orderId);
    expect(list?.payments.map((p) => [p.tender, p.amountCents, p.undone, p.canUndo])).toEqual([
      ['CUSTOMER_CREDIT', 2402, true, false],
      ['CUSTOMER_CREDIT', 2402, false, true],
    ]);
  });

  it('every undo reason puts the credit back, and none opens the drawer', async () => {
    await giveTheTerminalADrawer();
    const dana = await customer();
    await grant(dana, 1000);
    for (const reason of ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'] as const) {
      const orderId = await order(1000, { customerId: dana });
      const saved = await pay(
        { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 1000 },
        await context(),
      );
      expect(await onFile(dana), reason).toBe(0);
      const opened = (await written()).drawerOpens;
      const undone = await tenders.undo(
        location,
        { paymentId: saved.paymentId, orderId, expectedRevision: 2, reason },
        asManager(),
      );
      expect(undone.tender, reason).toBe('CUSTOMER_CREDIT');
      expect(await onFile(dana), reason).toBe(1000);
      expect(await status(orderId), reason).toBe('UNPAID');
      expect((await written()).drawerOpens, reason).toBe(opened);
    }
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: null })
      .where('id', '=', deviceId)
      .execute();
  });

  it('an undo keeps its rules: not on a completed order, not without REFUND or an approval; one part of a split', async () => {
    const dana = await customer();
    await grant(dana, 5000);
    const orderId = await order(2402, { customerId: dana });
    const credit = await pay(
      { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 },
      await context(),
    );
    const cash = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 2,
        tender: 'CASH',
        amountCents: 1202,
        dueCents: 1202,
        tenderedCents: 1202,
      },
      { actor, key: id(), canRecord: true },
    );
    const request = {
      paymentId: credit.paymentId,
      orderId,
      expectedRevision: 3,
      reason: 'WRONG_BUTTON',
    };
    // A cashier without REFUND and without an approval.
    await refused(
      () =>
        tenders.undo(location, request, { actor, key: id(), canRecord: true, canRefund: false }),
      { kind: 'FORBIDDEN' },
    );
    // The credit part alone: the order is partly paid again, the cash part stands.
    const undone = await tenders.undo(location, request, asManager());
    expect(undone).toMatchObject({ tender: 'CUSTOMER_CREDIT', amountCents: 1200 });
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    expect(await paidSum(orderId)).toBe(1202);
    expect(await onFile(dana)).toBe(5000);
    expect((await tenders.forOrder(location, orderId))?.dueCents).toBe(1200);
    expect(cash.paymentId).toBeTruthy();

    // A completed order: nothing is undone (it could not be paid again).
    const done = await order(1000, { customerId: dana });
    const paid = await pay(
      { orderId: done, expectedRevision: 1, amountCents: 1000, dueCents: 1000 },
      await context(),
    );
    await move(done, 'COMPLETED');
    await refused(
      () =>
        tenders.undo(
          location,
          { paymentId: paid.paymentId, orderId: done, expectedRevision: 3, reason: 'NOT_PAID' },
          asManager(),
        ),
      { kind: 'NOT_UNDOABLE' },
    );
    expect(await onFile(dana)).toBe(4000);
    expect(
      (await tenders.forOrder(location, done))?.payments.map((p) => [p.tender, p.canUndo]),
    ).toEqual([['CUSTOMER_CREDIT', false]]);
  });

  // ---- taking it back: a cancel ---------------------------------------------------------

  it('after a cancel every payment by credit still standing goes back on the file, as the person who cancelled; other payments stay', async () => {
    const dana = await customer();
    await grant(dana, 2000);
    const orderId = await order(3000, { customerId: dana });
    const one = await pay(
      { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 3000 },
      await context(),
    );
    const two = await pay(
      { orderId, expectedRevision: 2, amountCents: 800, dueCents: 1800 },
      await context(),
    );
    await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 3,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 1000,
        tenderedCents: 1000,
      },
      { actor, key: id(), canRecord: true },
    );
    expect(await onFile(dana)).toBe(0);
    const who = { employeeId: manager, deviceId };
    // While the order is live nothing is returned: only a cancel gives this without REFUND.
    const live = await written();
    expect(await tenders.returnCreditAfterCancel(location, orderId, who)).toEqual({
      returned: [],
      failed: [],
    });
    expect(await written()).toEqual(live);
    await move(orderId, 'CANCELLED', who);
    const out = await tenders.returnCreditAfterCancel(location, orderId, who);
    expect(out.failed).toEqual([]);
    expect(out.returned.map((r) => [r.paymentId, r.amountCents])).toEqual([
      [one.paymentId, 1200],
      [two.paymentId, 800],
    ]);
    expect(await onFile(dana)).toBe(2000);
    // The cash is still held: a person hands that back and records it.
    expect(await paidSum(orderId)).toBe(1000);
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    expect((await entries(dana)).map((e) => [e.kind, e.cents])).toEqual([
      ['GRANT', 2000],
      ['USE', -1200],
      ['USE', -800],
      ['RETURN', 1200],
      ['RETURN', 800],
    ]);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason', 'details'])
      .where('action', '=', 'TENDER_UNDONE')
      .where('target_id', 'in', [one.paymentId, two.paymentId])
      .execute();
    expect(audit).toHaveLength(2);
    for (const row of audit)
      expect(row).toMatchObject({
        actor_employee_id: manager,
        reason: 'MONEY_RETURNED',
        details: {
          tender: 'CUSTOMER_CREDIT',
          reason: 'MONEY_RETURNED',
          approvedBy: manager,
          overrideId: null,
          afterCancel: true,
        },
      });
    // Asked again (a retry): nothing left to return, nothing written.
    const before = await written();
    expect(await tenders.returnCreditAfterCancel(location, orderId, who)).toEqual({
      returned: [],
      failed: [],
    });
    expect(await written()).toEqual(before);
  });

  it('an order paid only by credit holds no money after its cancel', async () => {
    const dana = await customer();
    await grant(dana, 2402);
    const orderId = await order(2402, { customerId: dana });
    await pay({ orderId, expectedRevision: 1, amountCents: 2402, dueCents: 2402 }, await context());
    await move(orderId, 'CANCELLED');
    const out = await tenders.returnCreditAfterCancel(location, orderId, actor);
    expect(out.returned).toHaveLength(1);
    expect(await paidSum(orderId)).toBe(0);
    expect(await status(orderId)).toBe('UNPAID');
    expect((await orders.get(orderId))?.fulfillmentStatus).toBe('CANCELLED');
    expect(await onFile(dana)).toBe(2402);
  });

  it('when one credit cannot be put back, that payment stays standing and visible, and the others still go back', async () => {
    const dana = await customer();
    await grant(dana, 2000);
    const orderId = await order(3000, { customerId: dana });
    const lost = await pay(
      { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 3000 },
      await context(),
    );
    const kept = await pay(
      { orderId, expectedRevision: 2, amountCents: 800, dueCents: 1800 },
      await context(),
    );
    await move(orderId, 'CANCELLED');
    // The entry that says whose credit paid is gone (as after an erasure): no file to return to.
    await eraseEntry(dana, { paymentId: lost.paymentId });
    const out = await tenders.returnCreditAfterCancel(location, orderId, actor);
    expect(out.returned.map((r) => r.paymentId)).toEqual([kept.paymentId]);
    expect(out.failed).toEqual([{ paymentId: lost.paymentId, reason: 'NOT_UNDOABLE' }]);
    // The payment is still there for the Payment sheet and for the day's close, which
    // waits for money held on a cancelled order.
    expect(await paidSum(orderId)).toBe(1200);
    const list = await tenders.forOrder(location, orderId);
    expect(list?.payments.map((p) => [p.paymentId, p.tender, p.undone, p.canUndo])).toEqual([
      [lost.paymentId, 'CUSTOMER_CREDIT', false, false],
      [kept.paymentId, 'CUSTOMER_CREDIT', true, false],
    ]);
    // A manager's own undo of it is refused the same way, with nothing written.
    await refused(
      () =>
        tenders.undo(
          location,
          {
            paymentId: lost.paymentId,
            orderId,
            expectedRevision: list?.orderRevision ?? 0,
            reason: 'MONEY_RETURNED',
          },
          asManager(),
        ),
      { kind: 'NOT_UNDOABLE' },
    );
  });

  it('a cancel after the sale is not refused because the order was paid by credit', async () => {
    const dana = await customer();
    await grant(dana, 1000);
    const orderId = await order(1000, { customerId: dana });
    await pay({ orderId, expectedRevision: 1, amountCents: 1000, dueCents: 1000 }, await context());
    await move(orderId, 'COMPLETED');
    expect(await tenders.cancelAfterSaleRefusal(location, orderId, null)).toBeNull();
    // The completed order is cancelled (by hand) and its credit goes back.
    const current = await orders.get(orderId);
    if (!current) throw new Error('missing order');
    await orders.revise(orderId, current.revision, {
      snapshot: { ...current, revision: current.revision + 1, fulfillmentStatus: 'CANCELLED' },
      events: [
        {
          type: 'OrderCancelledAfterSale',
          reason: 'complaint',
          from: 'COMPLETED',
          approvedBy: manager,
        },
      ],
      actor: { employeeId: manager, deviceId },
      occurredAt: clock.now(),
    });
    const out = await tenders.returnCreditAfterCancel(location, orderId, {
      employeeId: manager,
      deviceId,
    });
    expect(out.returned).toHaveLength(1);
    expect(await onFile(dana)).toBe(1000);
    expect(await paidSum(orderId)).toBe(0);
  });

  // ---- refunds and corrections ----------------------------------------------------------

  it('the Cash or Credit part of an order also paid by credit can be refunded and returns no credit; the credit part cannot', async () => {
    const refunds = new TenderRefundStore(db, clock, systemIdGen);
    const asRefunder = () => ({
      actor: { employeeId: manager, deviceId },
      key: id(),
      canRefund: true,
    });
    for (const tender of ['CASH', 'CREDIT'] as const) {
      const dana = await customer();
      await grant(dana, 1200);
      const orderId = await order(2402, { customerId: dana });
      const credit = await pay(
        { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 },
        await context(),
      );
      const other = await tenders.record(
        location,
        {
          orderId,
          expectedRevision: 2,
          tender,
          amountCents: 1202,
          dueCents: 1202,
          ...(tender === 'CASH' ? { tenderedCents: 1202 } : {}),
        },
        { actor, key: id(), canRecord: true },
      );
      await move(orderId, 'COMPLETED');
      const list = await tenders.forOrder(location, orderId);
      expect(
        list?.payments.map((p) => [p.tender, p.canRefund, p.canUndo]),
        tender,
      ).toEqual([
        ['CUSTOMER_CREDIT', false, false],
        [tender, true, false],
      ]);
      // Asking to refund the credit itself is refused in plain words.
      await refused(
        () =>
          refunds.refund(
            location,
            {
              paymentId: credit.paymentId,
              orderId,
              expectedRevision: 4,
              amountCents: 100,
              reason: 'complaint',
            },
            asRefunder(),
          ),
        {
          kind: 'CUSTOMER_CREDIT',
          message: 'Customer credit is put back by undoing the payment or cancelling the order',
        },
      );
      const account = tender === 'CASH' ? 'REGISTER_CASH' : 'EXTERNAL_CARD';
      const before = await balance(account),
        redeemed = await balance('CUSTOMER_CREDIT_REDEEMED');
      const refund = await refunds.refund(
        location,
        {
          paymentId: other.paymentId,
          orderId,
          expectedRevision: 4,
          amountCents: 1202,
          reason: 'burnt',
        },
        asRefunder(),
      );
      expect(refund, tender).toMatchObject({ tender, amountCents: 1202, remainingCents: 0 });
      expect((await balance(account)) - before, tender).toBe(-1202);
      expect(await balance('CUSTOMER_CREDIT_REDEEMED'), tender).toBe(redeemed);
      // Part of what was paid went back: the credit part stands.
      expect(await status(orderId), tender).toBe('PARTIALLY_REFUNDED');
      expect(await onFile(dana), tender).toBe(0);
      expect(
        (await entries(dana)).map((e) => e.kind),
        tender,
      ).toEqual(['GRANT', 'USE']);
    }
  });

  it('a correction never touches a payment by credit; the Cash part of the same order can still be corrected', async () => {
    const corrections = new TenderCorrectionStore(db, clock, systemIdGen);
    const asCorrector = () => ({
      actor: { employeeId: manager, deviceId },
      key: id(),
      canCorrect: true,
    });
    const dana = await customer();
    await grant(dana, 1200);
    const orderId = await order(2402, { customerId: dana });
    const credit = await pay(
      { orderId, expectedRevision: 1, amountCents: 1200, dueCents: 2402 },
      await context(),
    );
    const cash = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 2,
        tender: 'CASH',
        amountCents: 1202,
        dueCents: 1202,
        tenderedCents: 1202,
      },
      { actor, key: id(), canRecord: true },
    );
    await move(orderId, 'COMPLETED');
    for (const to of ['CASH', 'CREDIT'] as const)
      await refused(
        () =>
          corrections.correct(
            location,
            {
              paymentId: credit.paymentId,
              orderId,
              expectedRevision: 4,
              tender: to,
              reason: 'wrong button',
            },
            asCorrector(),
          ),
        { kind: 'NOT_CORRECTABLE' },
      );
    const corrected = await corrections.correct(
      location,
      {
        paymentId: cash.paymentId,
        orderId,
        expectedRevision: 4,
        tender: 'CREDIT',
        reason: 'it was a card',
      },
      asCorrector(),
    );
    expect(corrected).toMatchObject({ from: 'CASH', to: 'CREDIT', amountCents: 1202 });
    const list = await tenders.forOrder(location, orderId);
    expect(list?.payments.map((p) => [p.originalTender, p.tender])).toEqual([
      ['CUSTOMER_CREDIT', 'CUSTOMER_CREDIT'],
      ['CASH', 'CREDIT'],
    ]);
    expect(await onFile(dana)).toBe(0);
  });

  // ---- deliveries, the drawer, the kitchen, the list ------------------------------------

  it('a delivery out with its driver is paid by credit at the counter; the driver collects that much less, and it is not card money', async () => {
    const dana = await customer();
    await grant(dana, 1000);
    const orderId = await order(4000, {
      customerId: dana,
      type: 'DELIVERY',
      status: 'OUT_FOR_DELIVERY',
    });
    const shiftId = await departFor(db, clock, location, orderId, actor);
    // Its cash is the driver's now...
    await refused(
      () =>
        tenders.record(
          location,
          {
            orderId,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: 4000,
            tenderedCents: 4000,
          },
          { actor, key: id(), canRecord: true },
        ),
      { kind: 'DRIVER_COLLECTS' },
    );
    // ...but credit off the file is not cash: the counter takes it, like Credit.
    const saved = await pay(
      { orderId, expectedRevision: 1, amountCents: 1000, dueCents: 4000 },
      await context(),
    );
    expect(saved).toMatchObject({ remainingCents: 3000, balanceCents: 0 });
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    const view = await new CashStore(db, clock, systemIdGen).view(location, shiftId);
    expect(view?.creditCents).toBe(0);
    expect(view?.orders.find((o) => o.orderId === orderId)).toMatchObject({
      totalCents: 4000,
      capturedCents: 1000,
      dueCents: 3000,
      creditCents: 0,
      paymentStatus: 'PARTIALLY_PAID',
      collectible: true,
    });
    expect(await tenders.forOrder(location, orderId)).toMatchObject({
      dueCents: 3000,
      counterCashAllowed: false,
    });
  });

  it('opens no drawer, sends nothing to the kitchen, and is listed as customer credit with its undo reasons', async () => {
    await giveTheTerminalADrawer();
    const dana = await customer();
    await grant(dana, 2000);
    // The drawer works at this terminal: a card slip at the counter opens it...
    const byCard = await order(500, { customerId: dana });
    const opened = (await written()).drawerOpens;
    await tenders.record(
      location,
      { orderId: byCard, expectedRevision: 1, tender: 'CREDIT', amountCents: 500 },
      { actor, key: id(), canRecord: true },
    );
    expect((await written()).drawerOpens).toBe(opened + 1);
    // ...and a payment by credit does not: nothing goes into the register.
    const orderId = await order(2000, { customerId: dana });
    const saved = await pay(
      { orderId, expectedRevision: 1, amountCents: 2000, dueCents: 2000 },
      await context(),
    );
    expect((await written()).drawerOpens).toBe(opened + 1);
    expect(
      await db
        .selectFrom('drawer_opens')
        .select('id')
        .where('payment_id', '=', saved.paymentId)
        .execute(),
    ).toEqual([]);
    // The kitchen is not told.
    expect(movesOnlyMoney([{ type: 'OrderCustomerCreditRecorded' }])).toBe(true);
    expect(movesOnlyMoney([{ type: 'OrderCustomerCreditRecorded' }, { type: 'OrderFired' }])).toBe(
      false,
    );
    expect(
      await db
        .selectFrom('production_tickets')
        .select('id')
        .where('order_id', '=', orderId)
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom('print_jobs').select('id').where('location_id', '=', location).execute(),
    ).toEqual([]);
    // Listed as its own kind: never Credit, never a card on the reader, never Cash.
    const list = await tenders.forOrder(location, orderId);
    expect(list?.payments).toHaveLength(1);
    expect(list?.payments[0]).toMatchObject({
      paymentId: saved.paymentId,
      tender: 'CUSTOMER_CREDIT',
      originalTender: 'CUSTOMER_CREDIT',
      amountCents: 2000,
      recordedBy: 'Sam',
      undone: false,
      canUndo: true,
      undoReasons: ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'],
      driverNotCashedOut: false,
      corrections: [],
      refunds: [],
      refundedCents: 0,
      canRefund: false,
    });
    expect(list?.payments[0]).not.toHaveProperty('tenderedCents');
    expect(list?.payments[0]).not.toHaveProperty('changeCents');
    expect(list).toMatchObject({ dueCents: 0, orderRevision: 2 });
    await db
      .updateTable('devices')
      .set({ drawer_printer_id: null })
      .where('id', '=', deviceId)
      .execute();
  });
});

describe.skipIf(!base)('the customer credit tender migration rolls back and applies again', () => {
  it('down() refuses new payments by credit and keeps what was recorded; up() takes them again', async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_customer_credit_down');
    const db = createDb({ connectionString: url });
    try {
      await resetAndMigrate(db);
      const arms = async () =>
        (
          await sql<{ def: string }>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
            WHERE conrelid = 'payments'::regclass AND conname = 'payments_tender_shape'`.execute(db)
        ).rows[0]?.def ?? '';
      const when = async () =>
        (
          await sql<{ def: string }>`SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger
            WHERE tgrelid = 'payments'::regclass AND tgname = 'recorded_tender_consistency'`.execute(
            db,
          )
        ).rows[0]?.def ?? '';
      expect(await arms()).toContain('CUSTOMER_CREDIT');
      expect(await when()).toContain('CUSTOMER_CREDIT');
      // Down to the ledger's migration: every later one (2026112403 too) comes off first.
      const down = await createMigrator(db).migrateTo('2026112401_customer_credits');
      expect(down.error).toBeUndefined();
      expect(down.results?.map((r) => r.migrationName)).toEqual([
        '2026120101_business_day_tills',
        '2026112901_usage_actuals',
        '2026112403_daily_close_customer_credit',
        '2026112402_customer_credit_tender',
      ]);
      expect(await arms()).not.toContain('CUSTOMER_CREDIT');
      expect(await when()).not.toContain('CUSTOMER_CREDIT');
      // The credit ledger itself stays: its own migration never rolls back by itself.
      expect(
        (
          await sql<{ n: string }>`SELECT count(*)::text AS n FROM customer_credit_entries`.execute(
            db,
          )
        ).rows[0]?.n,
      ).toBe('0');
      const again = await migrateToLatest(db);
      expect(again.applied).toEqual([
        '2026112402_customer_credit_tender',
        '2026112403_daily_close_customer_credit',
        '2026112901_usage_actuals',
        '2026120101_business_day_tills',
      ]);
      expect(await arms()).toContain('CUSTOMER_CREDIT');
      expect(await when()).toContain('CUSTOMER_CREDIT');
    } finally {
      await db.destroy();
    }
  });
});
