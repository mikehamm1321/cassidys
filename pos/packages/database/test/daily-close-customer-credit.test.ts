import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { BusinessDayCloseSchema, type DailyClosePreview } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { createMigrator, migrateToLatest, resetAndMigrate } from '../src/migrate';
import { OutboxQueue } from '../src/outbox/queue';
import { DailyCloseStore } from '../src/reports/daily-close';
import { OperationsReportStore } from '../src/reports/operations';
import { JournalExportStore } from '../src/reports/journal';
import { SettlementStore } from '../src/reports/settlements';
import { customerCreditDay } from './helpers/customer-credit-day';

/**
 * ADR-0019 (CUSTOMER_CREDITS.md section 6): a payment by a customer's credit in the day's
 * books. Its own line in the daily close, outside the shop's takings; its own tender in the
 * operations report; its own journal account; and never a card in the settlement.
 * The hand-worked day is `sixOrders` in helpers/customer-credit-day.ts.
 */
const base = testDatabaseBaseUrl();
const DAY = '2026-11-10';
const zero = { receivedCents: 0, refundedCents: 0, netCents: 0, tipCents: 0 };

describe.skipIf(!base)('customer credit in the day’s books (ADR-0019)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_close_customer_credit'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  const preview = (locationId: string, now: Date, date = DAY) =>
    new DailyCloseStore(db).preview(locationId, date, now);

  // ---- 1. Daily close ---------------------------------------------------------------------

  it('the close has a Customer credit line beside Cash, Credit and Online, outside the takings', async () => {
    const f = await customerCreditDay(db);
    await f.sixOrders();
    const r = await preview(f.locationId, f.clock.now());
    const t = r.totals.tenders;
    // Credit spent 2000 + 1000 + 1500 + 2500 − 2500 (D, wrong button) + 1500 + 2000 = 8000;
    // put back on the file as money given back 1500 (E's cancel); net 6500.
    expect(t.customerCredit).toEqual({
      receivedCents: 8000,
      refundedCents: 1500,
      netCents: 6500,
      tipCents: 0,
    });
    // Cash: B 2000 + F 3000 − F's refund 1000. Credit: C 2500. Nothing else.
    expect(t.cash).toEqual({
      receivedCents: 5000,
      refundedCents: 1000,
      netCents: 4000,
      tipCents: 0,
    });
    expect(t.credit).toEqual({
      receivedCents: 2500,
      refundedCents: 0,
      netCents: 2500,
      tipCents: 0,
    });
    expect(t.online).toEqual(zero);
    expect(t.otherCard).toEqual(zero);
    expect(t.testCard).toEqual(zero);
    // The shop's takings: cash + Credit + online + other card = 4000 + 2500 + 0 + 0 = 6500.
    expect(t.shopNetCents).toBe(6500);
    // Money handed back: F's cash refund, never E's credit put back.
    expect(t.shopRefundedCents).toBe(1000);
    expect(t.counterCashCents).toBe(4000);
    expect(t.driverCashCents).toBe(0);
    // What the day's orders were paid = cash + credit + online + other card + customer credit:
    // A 2000 + B 3000 + C 4000 + D 0 + E 0 + F (5000 − 1000) = 13000 = 4000 + 2500 + 6500.
    expect(
      t.cash.netCents +
        t.credit.netCents +
        t.online.netCents +
        t.otherCard.netCents +
        t.customerCredit.netCents,
    ).toBe(13_000);
    // And against the day's sales: A + B + C + D + F = 16500 sold (E cancelled: 1500 voided)
    // = paid 13000 + still owed (D) 2500 + money handed back on a sold order (F) 1000.
    expect(r.totals.sales).toMatchObject({
      orders: 5,
      totalCents: 16_500,
      voidedOrders: 1,
      voidedCents: 1500,
    });
    expect(t.shopNetCents + t.customerCredit.netCents + 2500 + t.shopRefundedCents).toBe(
      r.totals.sales.totalCents,
    );
    // The register moved by the cash only.
    expect(r.totals.register.movementCents).toBe(4000);
  });

  it('a payment by credit belongs to the business day its journal is dated, like Cash and Credit', async () => {
    // 03:59:59 on Nov 10 in Los Angeles is still Nov 9.
    const f = await customerCreditDay(db, '2026-11-10T11:59:59Z');
    const dana = await f.customer(5000);
    const late = await f.creditOrder(1200, dana);
    await f.payCredit(late, 1200);
    f.clock.set('2026-11-10T12:00:00Z'); // 04:00: Nov 10.
    const early = await f.creditOrder(800, dana);
    await f.payCredit(early, 800);
    expect(
      (await preview(f.locationId, f.clock.now(), '2026-11-09')).totals.tenders.customerCredit,
    ).toEqual({ receivedCents: 1200, refundedCents: 0, netCents: 1200, tipCents: 0 });
    expect((await preview(f.locationId, f.clock.now())).totals.tenders.customerCredit).toEqual({
      receivedCents: 800,
      refundedCents: 0,
      netCents: 800,
      tipCents: 0,
    });
  });

  it('credit paid on an order for a later day is not money taken ahead', async () => {
    const f = await customerCreditDay(db);
    const dana = await f.customer(5000);
    // Taken today for Thursday (no business date until its day): 1500 by credit, 1000 cash.
    const ahead = await f.creditOrder(2500, dana, { scheduledAt: '2026-11-12T19:00:00.000Z' });
    await f.payCredit(ahead, 1500);
    await f.pay(ahead, 'CASH', 1000);
    // Another, only by credit: no money at all was taken ahead for it.
    const creditOnly = await f.creditOrder(900, dana, { scheduledAt: '2026-11-12T19:00:00.000Z' });
    await f.payCredit(creditOnly, 900);
    const view = await f.review();
    expect(view.otherDays).toEqual({
      takenAhead: { orders: 1, cents: 1000, cashCents: 1000 },
      paidEarlier: { orders: 0, cents: 0, cashCents: 0 },
    });
    const t = view.report.totals.tenders;
    expect(t.customerCredit.netCents).toBe(2400);
    // Takings less money taken ahead plus money paid earlier = money paid on today's sales (none).
    expect(t.shopNetCents - (view.otherDays?.takenAhead.cents ?? NaN)).toBe(0);
  });

  // ---- 5. Money held on a cancelled order -------------------------------------------------

  it('a cancelled order still holding a payment by credit blocks the close until it goes back', async () => {
    const f = await customerCreditDay(db);
    const dana = await f.customer(3000);
    const o = await f.creditOrder(2189, dana);
    await f.payCredit(o, 2189);
    // The hub's automatic return did not happen (it failed): the credit is still on the order.
    const cancelled = await f.cancel(o);
    const held = await f.review();
    expect(held.readiness).toMatchObject({
      ready: false,
      cancelledWithPayments: [
        { orderId: o, displayNumber: cancelled.displayNumber, heldCents: 2189, blocks: true },
      ],
    });
    await expect(f.close()).rejects.toMatchObject({ kind: 'NOT_READY' });
    expect((await f.returnCredit(o)).returned).toHaveLength(1);
    const back = await f.review();
    expect(back.readiness.ready).toBe(true);
    expect(back.readiness.cancelledWithPayments).toBeUndefined();
    expect(back.report.totals.tenders.customerCredit).toEqual({
      receivedCents: 2189,
      refundedCents: 2189,
      netCents: 0,
      tipCents: 0,
    });
    expect(back.report.totals.tenders.shopRefundedCents).toBe(0);
  });

  // ---- The saved close and its database guard (2026112403) ----------------------------------

  it('a close saved from now on carries the line, and reads back exactly', async () => {
    const f = await customerCreditDay(db);
    const dana = await f.customer(3000);
    const o = await f.creditOrder(2000, dana);
    await f.payCredit(o, 2000);
    await f.complete(o);
    const closed = await f.close();
    expect(closed.report.totals.tenders.customerCredit).toEqual({
      receivedCents: 2000,
      refundedCents: 0,
      netCents: 2000,
      tipCents: 0,
    });
    expect(closed.report.totals.tenders.shopNetCents).toBe(0);
    const row = await db
      .selectFrom('business_days')
      .select(sql`report->'totals'->'tenders'->'customerCredit'`.as('line'))
      .where('id', '=', closed.id)
      .executeTakeFirstOrThrow();
    expect(row.line).toEqual({
      receivedCents: 2000,
      refundedCents: 0,
      netCents: 2000,
      tipCents: 0,
    });
    expect((await f.review(DAY)).report).toEqual(closed.report);
  });

  /**
   * Writes a close row by hand, as the store does (exclusive gate, audit, outbox, one
   * read-committed transaction), with the report changed by `edit`: a close saved by the
   * release before this one has no customerCredit key.
   */
  async function saveByHand(
    f: Awaited<ReturnType<typeof customerCreditDay>>,
    edit: (report: DailyClosePreview) => unknown,
  ) {
    const closeId = systemIdGen.next(),
      now = f.clock.now();
    await db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(business_day_gate(${f.locationId}::uuid))`.execute(
          trx,
        );
        const report = await new DailyCloseStore(db).previewInTransaction(
          trx,
          f.locationId,
          DAY,
          now,
        );
        await trx
          .insertInto('business_days')
          .values({
            id: closeId,
            location_id: f.locationId,
            business_date: DAY,
            closed_at: now,
            actor_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            employee_name: 'Synthetic manager',
            command_key: `close-day:${closeId}`,
            command_hash: closeId,
            report: JSON.stringify(edit(report)),
          })
          .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: systemIdGen.next(),
            location_id: f.locationId,
            occurred_at: now,
            actor_employee_id: f.actor.employeeId,
            device_id: f.actor.deviceId,
            action: 'BUSINESS_DAY_CLOSED',
            target_type: 'business_day',
            target_id: closeId,
            reason: null,
            details: JSON.stringify({ businessDate: DAY }),
            request_id: null,
          })
          .execute();
        await OutboxQueue.enqueue(trx, {
          id: systemIdGen.next(),
          locationId: f.locationId,
          topic: `money.${f.locationId}`,
          eventType: 'business-day.closed',
          payload: { closeId, businessDate: DAY },
          availableAt: now,
        });
      });
    return closeId;
  }
  const withoutLine = (report: DailyClosePreview) => {
    const { customerCredit: _gone, ...tenders } = report.totals.tenders;
    return { ...report, totals: { ...report.totals, tenders } };
  };

  it('a close saved before the line existed stays valid and readable, as zero', async () => {
    const f = await customerCreditDay(db);
    await f.record(await f.order(1500), 'CASH');
    const closeId = await saveByHand(f, withoutLine);
    const row = await db
      .selectFrom('business_days')
      .select('report')
      .where('id', '=', closeId)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(row.report)).not.toContain('customerCredit');
    const view = await f.review(DAY);
    expect(view.close?.id).toBe(closeId);
    expect(view.report.totals.tenders.customerCredit).toEqual(zero);
    expect(view.report.totals.tenders.cash.netCents).toBe(1500);
    expect(BusinessDayCloseSchema.parse({ ...view.close, report: row.report }).report).toEqual(
      view.report,
    );
  });

  it('the guard still refuses any other shape: an unknown key, a missing line, a fraction of a cent', async () => {
    const f = await customerCreditDay(db);
    const refusals: ((r: DailyClosePreview) => unknown)[] = [
      (r) => ({
        ...r,
        totals: { ...r.totals, tenders: { ...r.totals.tenders, storeCredit: zero } },
      }),
      (r) => ({
        ...r,
        totals: {
          ...r.totals,
          tenders: { ...r.totals.tenders, customerCredit: { ...zero, netCents: 0.5 } },
        },
      }),
      (r) => ({
        ...r,
        totals: {
          ...r.totals,
          tenders: { ...r.totals.tenders, customerCredit: { netCents: 0 } },
        },
      }),
      (r) => {
        const { cash: _gone, ...tenders } = r.totals.tenders;
        return { ...r, totals: { ...r.totals, tenders } };
      },
    ];
    for (const edit of refusals)
      await expect(saveByHand(f, edit)).rejects.toThrow(/complete report/);
    expect(
      await db
        .selectFrom('business_days')
        .select('id')
        .where('location_id', '=', f.locationId)
        .execute(),
    ).toEqual([]);
  });

  // ---- 2. Operations report -------------------------------------------------------------

  it('the operations report has its own Customer credit row, after Online, and still balances with the close', async () => {
    const f = await customerCreditDay(db);
    await f.sixOrders();
    const r = await new OperationsReportStore(db).report(
      f.locationId,
      { from: DAY, to: DAY },
      f.clock.now(),
    );
    // Shares of 13000: cash 4000 → 3077 bps, Credit 2500 → 1923, customer credit 6500 → 5000.
    expect(r.tenders).toEqual({
      rows: [
        { tender: 'CASH', count: 2, cents: 4000, shareBps: 3077 },
        { tender: 'CREDIT', count: 1, cents: 2500, shareBps: 1923 },
        { tender: 'CUSTOMER_CREDIT', count: 6, cents: 6500, shareBps: 5000 },
      ],
      cents: 13_000,
      tipCents: 0,
    });
    expect(r.undone).toEqual({
      count: 2,
      cents: 4000,
      byReason: [
        { reason: 'WRONG_BUTTON', label: 'Wrong button', count: 1, cents: 2500 },
        { reason: 'MONEY_RETURNED', label: expect.any(String) as string, count: 1, cents: 1500 },
      ],
    });
    expect(r.refunds).toMatchObject({
      count: 1,
      cents: 1000,
      byTender: [{ tender: 'CASH', count: 1, cents: 1000 }],
    });
    // The balance checks of report-operations.test.ts, with the customer credit line in them.
    const t = (await preview(f.locationId, f.clock.now())).totals.tenders;
    const row = (tender: string) => r.tenders.rows.find((x) => x.tender === tender);
    expect((row('CASH')?.cents ?? 0) + t.cash.tipCents).toBe(t.cash.netCents);
    expect((row('CREDIT')?.cents ?? 0) + t.credit.tipCents).toBe(t.credit.netCents);
    expect((row('CUSTOMER_CREDIT')?.cents ?? 0) + t.customerCredit.tipCents).toBe(
      t.customerCredit.netCents,
    );
    expect(row('CARD_READER')).toBeUndefined();
    expect(t.online.netCents).toBe(0);
    expect(t.otherCard.netCents).toBe(0);
    expect(r.tenders.cents + r.tenders.tipCents).toBe(t.shopNetCents + t.customerCredit.netCents);
    expect(r.refunds.cents).toBe(
      t.cash.refundedCents +
        t.credit.refundedCents +
        t.customerCredit.refundedCents -
        r.undone.byReason
          .filter((u) => u.reason === 'MONEY_RETURNED')
          .reduce((s, u) => s + u.cents, 0),
    );
  });

  // ---- 3. Journal export ------------------------------------------------------------------

  it('a day with payments by credit and their undos exports and balances, on its own account', async () => {
    const f = await customerCreditDay(db);
    await f.sixOrders();
    f.clock.set('2026-11-11T12:30:00Z'); // the day ended at 04:00 (12:00Z); 15 minutes passed.
    const out = await new JournalExportStore(db).export(
      f.locationId,
      { from: DAY, to: DAY },
      f.clock.now(),
    );
    const entry = out.days[0]?.entry;
    expect(out.days).toHaveLength(1);
    // Sales 2000 + 3000 + 4000 + 2500 + 5000 = 16500 (E cancelled the same day: nothing).
    // Debits: cash 4000, card terminal 2500, credit redeemed 6500, D still owed 2500, F's
    // refund 1000 = 16500.
    expect(entry?.lines.map((l) => [l.account, l.debitCents, l.creditCents])).toEqual([
      ['CASH', 4000, 0],
      ['CARD_TERMINAL', 2500, 0],
      ['CUSTOMER_CREDIT_REDEEMED', 6500, 0],
      ['UNPAID_ORDERS', 2500, 0],
      ['REFUNDS', 1000, 0],
      ['SALES', 0, 16_500],
    ]);
    expect(entry?.lines.find((l) => l.account === 'CUSTOMER_CREDIT_REDEEMED')?.memo).toBe(
      'Customer credit spent on orders, not money received (6 customer credit payments, 2 undone payments)',
    );
    expect(entry?.lines.some((l) => l.account === 'CUSTOMER_CREDITS')).toBe(false);
  });

  it('the export still refuses a ledger account it does not know', async () => {
    const f = await customerCreditDay(db);
    await f.record(await f.order(1000), 'CASH');
    const kind = (await db.selectFrom('money_accounts').select('kind').distinct().execute()).map(
      (a) => a.kind,
    );
    expect(kind).toContain('CUSTOMER_CREDIT_REDEEMED');
    f.clock.set('2026-11-11T12:30:00Z');
    // An account the mapping does not know, posted on the day: made by hand inside a
    // transaction that the refusal rolls back (the table's own rules forbid it otherwise).
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`DO $$ DECLARE c record; BEGIN
          FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='money_accounts'::regclass AND contype='c' LOOP
            EXECUTE format('ALTER TABLE money_accounts DROP CONSTRAINT %I',c.conname);
          END LOOP; END $$`.execute(trx);
        await sql`ALTER TABLE money_accounts DISABLE TRIGGER money_accounts_append_only`.execute(
          trx,
        );
        await sql`UPDATE money_accounts SET kind='SOMETHING_NEW'
          WHERE location_id=${f.locationId} AND kind='REGISTER_CASH'`.execute(trx);
        await new JournalExportStore(trx).export(
          f.locationId,
          { from: DAY, to: DAY },
          f.clock.now(),
        );
      }),
    ).rejects.toThrow(/Ledger account SOMETHING_NEW has no journal account/);
  });

  // ---- 4. Settlements -------------------------------------------------------------------

  it('payments by credit leave the Credit line and the card settlement exactly as without them', async () => {
    const withCredit = await customerCreditDay(db);
    await withCredit.sixOrders();
    // The same Credit payment (C's 2500) in a shop with no credit at all.
    const without = await customerCreditDay(db);
    const c = await without.creditOrder(2500, null);
    await without.pay(c, 'CREDIT', 2500);
    const settle = async (f: typeof withCredit) => ({
      day: await new SettlementStore(db, f.clock, systemIdGen).day(f.locationId, DAY),
      credit: (await preview(f.locationId, f.clock.now())).totals.tenders.credit,
    });
    const a = await settle(withCredit),
      b = await settle(without);
    expect(a.day.pos).toEqual({
      salesCount: 1,
      salesCents: 2500,
      refundsCount: 0,
      refundsCents: 0,
    });
    expect(a.day.pos).toEqual(b.day.pos);
    expect(a.credit).toEqual(b.credit);
    expect(a.day.reconciliation).toEqual(b.day.reconciliation);
  });
});

describe.skipIf(!base)('the close guard migration (2026112403)', () => {
  it('rolls back to the guard before it and forward again', async () => {
    const db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_close_guard_migration'),
    });
    try {
      await resetAndMigrate(db);
      const guard = async () =>
        (
          await sql<{
            def: string;
          }>`SELECT pg_get_functiondef('validate_business_day_close'::regproc) AS def`.execute(db)
        ).rows[0]?.def ?? '';
      expect(await guard()).toContain('customerCredit');
      // Down to the migration before it: every later one (the empty usage table too) comes off.
      const down = await createMigrator(db).migrateTo('2026112402_customer_credit_tender');
      expect(down.error).toBeUndefined();
      expect(down.results?.map((r) => r.migrationName)).toEqual([
        '2026120101_business_day_tills',
        '2026112901_usage_actuals',
        '2026112403_daily_close_customer_credit',
      ]);
      expect(await guard()).not.toContain('customerCredit');
      expect(await guard()).toContain('A business-day close requires a complete report');
      const again = await migrateToLatest(db);
      expect(again.applied).toEqual([
        '2026112403_daily_close_customer_credit',
        '2026112901_usage_actuals',
        '2026120101_business_day_tills',
      ]);
      expect(await guard()).toContain('customerCredit');
    } finally {
      await db.destroy();
    }
  });
});
