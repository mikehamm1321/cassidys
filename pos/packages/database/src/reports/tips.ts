import { sql, type Transaction } from 'kysely';
import { TipsReportQuerySchema, TipsReportSchema, type TipsReport } from '@cassidys/contracts';
import { cents, tipsByEmployee } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { DailyCloseStore } from './daily-close';

type Trx = Transaction<Database>;

/**
 * M6-T12d: tips by employee for one business day. Strictly read-only: one repeatable-read
 * snapshot, SELECTs only, no audit row, no idempotency key, no outbox event.
 *
 * The day, its window and its as-of instant come from the daily close itself (the same
 * previewInTransaction call), and every journal-backed fact uses the journal's own
 * business_date, as the close does; nothing here recomputes the business-day rule.
 *  - Card tips: payments recorded this day with a tip, given to the driver whose delivery
 *    earned it (the CARD_TIP_EARNED cash movement, as of the report). None yet: unassigned.
 *  - Cash tips declared: CASH_TIPS_DECLARED movements inside the day's window (they have no
 *    journal row; the close counts No sale presses in the same window the same way).
 *  - Paid out: CARD_TIP_PAID allocations whose payout journal is on this day.
 *  - Owed: everything earned minus everything paid up to the as-of instant, which must equal
 *    the ledger's driver tips payable.
 * The pure function throws when card tips or payouts disagree with the daily close.
 */
export class TipsReportStore {
  constructor(private readonly db: Db) {}

  async report(locationId: string, rawDate: string | undefined, now: Date): Promise<TipsReport> {
    const query = TipsReportQuerySchema.parse({ date: rawDate });
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, query.date, now));
  }

  private async read(
    trx: Trx,
    locationId: string,
    date: string | undefined,
    now: Date,
  ): Promise<TipsReport> {
    const close = await new DailyCloseStore(this.db).previewInTransaction(
      trx,
      locationId,
      date,
      now,
    );
    const day = close.businessDate,
      start = new Date(close.periodStart),
      end = new Date(close.periodEnd),
      asOf = new Date(close.asOf);
    const captures = await sql<{ tip: string; employee_id: string | null }>`
      SELECT p.tip_cents::text AS tip, earned.driver_id AS employee_id
      FROM payments p
      JOIN journal_transactions j ON j.id = p.journal_id
      LEFT JOIN LATERAL (
        SELECT m.driver_id FROM driver_cash_movements m
        JOIN journal_transactions mj ON mj.id = m.journal_id
        WHERE m.location_id = p.location_id AND m.payment_id = p.id
          AND m.payload->>'type' = 'CARD_TIP_EARNED' AND mj.recorded_at <= ${asOf}
        ORDER BY m.sequence LIMIT 1) earned ON true
      WHERE p.location_id = ${locationId} AND p.tip_cents <> 0
        AND j.business_date = ${day}::date AND j.recorded_at <= ${asOf} AND j.recorded_at < ${end}
      ORDER BY p.id`.execute(trx);
    const declarations = await sql<{ employee_id: string; amount: string }>`
      SELECT m.driver_id AS employee_id, (m.payload->>'amountCents') AS amount
      FROM driver_cash_movements m
      WHERE m.location_id = ${locationId} AND m.payload->>'type' = 'CASH_TIPS_DECLARED'
        AND m.recorded_at >= ${start} AND m.recorded_at < ${end} AND m.recorded_at <= ${asOf}
      ORDER BY m.sequence`.execute(trx);
    const payouts = await sql<{ employee_id: string; amount: string }>`
      SELECT m.driver_id AS employee_id, sum(a.amount_cents)::text AS amount
      FROM driver_tip_allocations a
      JOIN driver_cash_movements m ON m.id = a.payout_entry_id
      JOIN journal_transactions j ON j.id = m.journal_id
      WHERE a.location_id = ${locationId} AND j.business_date = ${day}::date
        AND j.recorded_at <= ${asOf} AND j.recorded_at < ${end}
      GROUP BY m.driver_id`.execute(trx);
    const balances = await sql<{ employee_id: string; earned: string; paid: string }>`
      WITH earned AS (
        SELECT m.driver_id, sum((m.payload->>'amountCents')::bigint) AS cents
        FROM driver_cash_movements m JOIN journal_transactions j ON j.id = m.journal_id
        WHERE m.location_id = ${locationId} AND m.payload->>'type' = 'CARD_TIP_EARNED'
          AND j.recorded_at <= ${asOf}
        GROUP BY m.driver_id),
      paid AS (
        SELECT m.driver_id, sum(a.amount_cents) AS cents
        FROM driver_tip_allocations a
        JOIN driver_cash_movements m ON m.id = a.payout_entry_id
        JOIN journal_transactions j ON j.id = m.journal_id
        WHERE a.location_id = ${locationId} AND j.recorded_at <= ${asOf}
        GROUP BY m.driver_id)
      SELECT COALESCE(e.driver_id, p.driver_id) AS employee_id,
        COALESCE(e.cents, 0)::text AS earned, COALESCE(p.cents, 0)::text AS paid
      FROM earned e FULL JOIN paid p ON p.driver_id = e.driver_id`.execute(trx);
    const ledger = await trx
      .selectFrom('journal_postings as p')
      .innerJoin('journal_transactions as j', 'j.id', 'p.transaction_id')
      .innerJoin('money_accounts as a', 'a.id', 'p.account_id')
      .select(sql<string>`COALESCE(sum(p.delta_cents), 0)::text`.as('balance'))
      .where('j.location_id', '=', locationId)
      .where('a.kind', '=', 'DRIVER_TIPS_PAYABLE')
      .where('j.recorded_at', '<=', asOf)
      .executeTakeFirstOrThrow();
    const ids = [
      ...new Set([
        ...captures.rows.flatMap((r) => (r.employee_id === null ? [] : [r.employee_id])),
        ...declarations.rows.map((r) => r.employee_id),
        ...payouts.rows.map((r) => r.employee_id),
        ...balances.rows.map((r) => r.employee_id),
      ]),
    ];
    // Display name only (card: no other employee or customer data in this report).
    const employees =
      ids.length === 0
        ? []
        : await trx
            .selectFrom('employees')
            .select(['id', 'display_name as displayName'])
            .where('location_id', '=', locationId)
            .where('id', 'in', ids)
            .execute();
    const amount = (text: string) => cents(Number(text));
    const t = close.totals;
    const figures = tipsByEmployee({
      employees,
      captures: captures.rows.map((r) => ({ tipCents: amount(r.tip), employeeId: r.employee_id })),
      declarations: declarations.rows.map((r) => ({
        employeeId: r.employee_id,
        amountCents: amount(r.amount),
      })),
      payouts: payouts.rows.map((r) => ({
        employeeId: r.employee_id,
        amountCents: amount(r.amount),
      })),
      balances: balances.rows.map((r) => ({
        employeeId: r.employee_id,
        earnedCents: amount(r.earned),
        paidCents: amount(r.paid),
      })),
      close: {
        // Every tender's tips, test cards included: a tip on a test card is still recorded.
        tipCents: [
          t.tenders.cash,
          t.tenders.credit,
          t.tenders.online,
          t.tenders.otherCard,
          t.tenders.testCard,
          // ADR-0019: a payment by credit carries no tip; summed so no line is ever left out.
          t.tenders.customerCredit,
        ].reduce((s, x) => s + x.tipCents, 0),
        cardTipsPaidCents: t.register.cardTipsPaidCents,
      },
      // The payable account is credited (negative) when a tip is earned.
      ledgerOwedCents: cents(-Number(ledger.balance)),
    });
    return TipsReportSchema.parse({
      businessDate: day,
      timeZone: close.timeZone,
      cutoff: close.cutoff,
      periodStart: close.periodStart,
      periodEnd: close.periodEnd,
      asOf: close.asOf,
      generatedAt: close.generatedAt,
      ...figures,
    });
  }
}
