import { sql, type RawBuilder } from 'kysely';
import type { OperationsTender } from '@cassidys/contracts';
import { addDays, zonedInstant } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * Wave R1 (C1, C2; owner decision Q-128): the one definition of what the sales reports count.
 * Every report store (sales, summary, trend, operations, delivery, customers, service,
 * staffing history) takes its orders from `countedOrder` and its refunds from `refundsGiven`.
 *
 * ORDERS. An order counts when its business date is in the range (set when it is sent; a
 * business day runs from the 4 AM cutoff to the next, in the shop's time zone), and it is not
 * a draft and not cancelled. Gross is its line totals before discounts; net is gross minus
 * discounts, before tax and fees. These keep the meaning they had before this wave, so no
 * earlier figure moves.
 *
 * REFUNDS (Q-128: "a refund counts on the business day it was given, as the daily close
 * does"). The daily close builds its "money returned" from three kinds of record, each dated
 * by the business date of its journal transaction, recorded before the end of the window and
 * not after now (`reports/daily-close.ts`, the receipts it passes to `dailyCloseTotals`):
 *
 *  1. A recorded refund (`tender_refunds`, daily-close.ts:186-205): Cash or Credit given back
 *     on a completed sale. Returned = its amount, on the refund's own day.
 *  2. A card refund the card company confirmed (`card_refunds`, state SUCCEEDED,
 *     daily-close.ts:206-224). A refund on a TEST card is its own line, never the shop's money.
 *  3. An undone payment whose reason is "money given back" (`payments` with a negative
 *     amount, undo reason MONEY_RETURNED, daily-close.ts:150-158). Returned = the amount
 *     taken back. Other undos (wrong button, not paid) only lower what was received.
 *
 * The close never takes any of these off its sales: its net is the day's orders
 * (domain `dailyCloseTotals`, daily-close.ts:52-56 there); money returned lowers the tenders
 * (`refundedCents`, `shopRefundedCents`). The bookkeeper's journal is where a refund lowers
 * sales: kinds 1 and 2 post to "Refunds given" while their order counts, sales tax stays as
 * charged (domain journal.ts:249-252; database journal.ts:125-126), and kind 3 is not a
 * refund there (it makes the order owe again, or stops a cancelled order holding money).
 *
 * So the reports' **Refunds** are kinds 1 and 2 (TEST cards left out), on the business day
 * each was recorded, whatever day the order was sold: the journal's "Refunds given" and the
 * operations report's refunds. One known gap (review, 2026-11-29): the journal posts a refund
 * on a Stripe TEST card as "Refunds given" too, and these reports leave it out (test cards
 * are not money). Card refunds are TEST-only today and Stripe is switched off at the shop
 * (ADR-0014), so this only shows on a practice hub. **Net after refunds** is net minus those refunds,
 * as the journal's Sales − Discounts − Refunds given (a refund is the money handed back,
 * tax included; tax stays as charged). Refunds are never spread over items: the product mix,
 * menu groups and toppings stay as sold.
 *
 * Kind 3 is a payment reversal, never a refund here: it stays under "payments undone" in the
 * operations report. Taking it off net as well would count a cancelled sale twice (the
 * cancelled order is already out of net). For one day, the close's shop money returned =
 * Refunds + undos with "money given back" on Cash, Credit and the card reader (the
 * reconciliation test holds this).
 *
 * Why a refund's order is always a counted order: a recorded refund needs a completed sale
 * (accounting/tender-refund.ts, NOT_REFUNDABLE), a completed order can only be cancelled
 * after the sale, and that is refused once anything was refunded (accounting/tender.ts,
 * `cancelAfterSaleRefusal`, REFUNDED). Card refunds are only possible on TEST cards today
 * (accounting/card-refunds.ts, NOT_REFUNDABLE unless TEST), which are left out.
 *
 * CANCEL AFTER THE SALE (Q-81, `OrderCancelledAfterSale`). The daily close reads each day as
 * it stood at its end (the order's newest revision before the window's end,
 * daily-close.ts:81-86): cancelled on its own business day, the order is not a sale that day
 * (it is a void); cancelled on a later business day, the original day's sale STAYS, and the
 * change day shows it as an earlier-order change (minus its net, tax, fees and total, one
 * more void; daily-close.ts:105-122 and domain `dailyCloseTotals` `earlierOrderChanges`).
 * The money handed back for it is an undo with "money given back" (kind 3) on the day it was
 * recorded. The journal does the same (a sale on its day, the reversal on the cancel day).
 *
 * The reports read each order as it is now, so a cancelled order is not counted on its own
 * day at all, whenever it was cancelled. On the day the order was sold and cancelled the
 * reports agree with the close and the journal. For an order sold on one day and cancelled
 * on a later one, a report of the earlier day alone no longer has the sale the close kept;
 * over a range that holds both days the net agrees with the close's net plus its earlier-order
 * changes. Keeping that sale on its day in the reports would move figures already reported,
 * so it is left to the lead and the owner (see REPORTS.md, wave R1; Q-131).
 *
 * The same holds for ANY later change to an earlier day's order, not only a cancel: an order
 * edited on a later business day (a payment undone, then a discount added) is read at its new
 * amounts on its own day here, while the close keeps the day as it stood and shows the change
 * as an earlier-order change on the day it was made. A closed day's report can therefore move
 * after the close; over a range holding both days the figures agree.
 */

export interface ReportRange {
  from: string;
  to: string;
}

/**
 * The counted orders, as a WHERE condition on the `orders` table under `alias`: this shop,
 * business date in the range, not a draft, not cancelled.
 */
export function countedOrder(
  alias: string,
  locationId: string,
  range: ReportRange,
): RawBuilder<boolean> {
  const col = (name: string) => sql.ref(`${alias}.${name}`);
  return sql<boolean>`${col('location_id')} = ${locationId}
    AND ${col('business_date')} BETWEEN ${range.from}::date AND ${range.to}::date
    AND ${col('fulfillment_status')} NOT IN ('DRAFT', 'CANCELLED')`;
}

/**
 * Every counted order of the shop on any business date (the customer report's history: is a
 * customer new, did a regular stop): sent (it has a business date), not a draft, not
 * cancelled. The same rule as `countedOrder` without the range.
 */
export function countedOrderAnyDay(alias: string, locationId: string): RawBuilder<boolean> {
  const col = (name: string) => sql.ref(`${alias}.${name}`);
  return sql<boolean>`${col('location_id')} = ${locationId}
    AND ${col('business_date')} IS NOT NULL
    AND ${col('fulfillment_status')} NOT IN ('DRAFT', 'CANCELLED')`;
}

/**
 * The money window of a range, as the daily close draws it: from the first date's cutoff to
 * the cutoff after the last date, and "as of" now (never past the window's last instant).
 */
export interface ReportWindow {
  start: Date;
  end: Date;
  asOf: Date;
}
export function reportWindow(
  location: { timezone: string; business_day_cutoff: string },
  range: ReportRange,
  now: Date,
): ReportWindow {
  const start = zonedInstant(range.from, location.business_day_cutoff, location.timezone);
  const end = zonedInstant(addDays(range.to, 1), location.business_day_cutoff, location.timezone);
  return { start, end, asOf: new Date(Math.min(now.getTime(), end.getTime() - 1)) };
}

/** One refund given: a recorded refund or a confirmed card refund (never a TEST card). */
export interface RefundGiven {
  kind: 'RECORDED' | 'CARD';
  /** The business date it was recorded on (its journal's), not the order's. */
  businessDate: string;
  orderId: string;
  /** Who recorded it (a recorded refund's command actor; a card refund's requester). */
  employeeId: string | null;
  tender: OperationsTender;
  /** The fixed reason as stored; matched against the labels by the report that shows it. */
  reason: string | null;
  cents: number;
}

/** The tender as the daily close groups a payment; null for a TEST card (not money). */
export function tenderOf(kind: string, environment: string | null): OperationsTender | null {
  if (environment === 'TEST') return null;
  if (kind === 'CASH') return 'CASH';
  if (kind === 'CARD_EXTERNAL') return 'CREDIT';
  // ADR-0019: credit on a customer's file; its own row, never a card.
  if (kind === 'CUSTOMER_CREDIT') return 'CUSTOMER_CREDIT';
  return 'CARD_READER';
}

/**
 * The refunds given on the range's business dates (Q-128), oldest first. Reads only; run it
 * inside the report's snapshot. `window` is `reportWindow` of the same range.
 */
export async function refundsGiven(
  db: Db,
  locationId: string,
  range: ReportRange,
  window: Pick<ReportWindow, 'end' | 'asOf'>,
): Promise<RefundGiven[]> {
  const inRange = sql<boolean>`j.business_date BETWEEN ${range.from}::date AND ${range.to}::date
    AND j.recorded_at <= ${window.asOf} AND j.recorded_at < ${window.end}`;
  const rows = (
    await sql<{
      kind: 'RECORDED' | 'CARD';
      businessDate: string;
      orderId: string;
      employeeId: string | null;
      tenderType: string;
      environment: string | null;
      reason: string | null;
      cents: number;
      recordedAt: Date;
      id: string;
    }>`
      SELECT 'RECORDED' AS kind, j.business_date::text AS "businessDate", r.order_id AS "orderId",
             c.actor_id AS "employeeId",
             CASE WHEN r.tender = 'CASH' THEN 'CASH' ELSE 'CARD_EXTERNAL' END AS "tenderType",
             NULL::text AS environment, c.request->>'reason' AS reason,
             r.amount_cents AS cents, j.recorded_at AS "recordedAt", r.id::text AS id
      FROM tender_refunds r
      JOIN journal_transactions j ON j.id = r.journal_id
      JOIN money_commands c ON c.id = r.command_id
      WHERE r.location_id = ${locationId} AND ${inRange}
      UNION ALL
      SELECT 'CARD', j.business_date::text, r.order_id, r.requested_by,
             p.tender_type, p.provider_environment, r.reason::text,
             r.amount_cents, j.recorded_at, r.id::text
      FROM card_refunds r
      JOIN payments p ON p.id = r.payment_id
      JOIN journal_transactions j ON j.id = r.journal_id
      WHERE r.location_id = ${locationId} AND r.state = 'SUCCEEDED'
        AND p.provider_environment IS DISTINCT FROM 'TEST' AND ${inRange}
      ORDER BY "recordedAt", id`.execute(db)
  ).rows;
  return rows.flatMap((r) => {
    const tender = tenderOf(r.tenderType, r.environment);
    if (tender === null) return [];
    return [
      {
        kind: r.kind,
        businessDate: r.businessDate,
        orderId: r.orderId,
        employeeId: r.employeeId,
        tender,
        reason: r.reason,
        cents: r.cents,
      },
    ];
  });
}

/** Count and cents of some refunds. */
export function refundTotals(refunds: readonly RefundGiven[]): { count: number; cents: number } {
  return { count: refunds.length, cents: refunds.reduce((s, r) => s + r.cents, 0) };
}

/** Refunds per business date they were given. */
export function refundsByDay(
  refunds: readonly RefundGiven[],
): Map<string, { count: number; cents: number }> {
  const out = new Map<string, { count: number; cents: number }>();
  for (const r of refunds) {
    const day = out.get(r.businessDate) ?? { count: 0, cents: 0 };
    day.count += 1;
    day.cents += r.cents;
    out.set(r.businessDate, day);
  }
  return out;
}

/** The shop's time zone and cutoff, for `reportWindow`. */
export async function reportLocation(
  db: Db,
  locationId: string,
): Promise<{ timezone: string; business_day_cutoff: string }> {
  return db
    .selectFrom('locations')
    .select(['timezone', 'business_day_cutoff'])
    .where('id', '=', locationId)
    .executeTakeFirstOrThrow();
}

/**
 * Runs `read` in one read-only repeatable-read snapshot (C4), or inside the caller's when
 * `db` already is a transaction (the summary runs the sales report inside its own).
 */
export function inReportSnapshot<T>(db: Db, read: (trx: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction) return read(db);
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute((trx) => read(trx));
}
