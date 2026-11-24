import { sql, type Transaction } from 'kysely';
import {
  CANCEL_REASON_LABELS,
  CARD_REFUND_REASON_LABELS,
  CHANNEL_ROW_NAMES,
  OTHER_REASON_LABEL,
  OperationsReportSchema,
  OperationsTenderSchema,
  RECORDED_REFUND_REASON_LABELS,
  UNDO_REASON_LABELS,
  UNRECORDED_ROW_NAME,
  isSelfServiceChannel,
  type OperationsEmployeeRow,
  type OperationsEmployeeTotals,
  type OperationsReport,
  type OperationsTender,
  type TenderUndoReason,
} from '@cassidys/contracts';
import { addDays, zonedInstant } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { compareOperations, previousRangeOf } from './compare';

type Trx = Transaction<Database>;
type Channel = Parameters<typeof isSelfServiceChannel>[0];

/**
 * Wave 10: the operations report (who sold what, and where money leaks), by employee.
 * Strictly read-only: one repeatable-read snapshot, SELECTs only.
 *
 * Order figures use the sales report's counting (orders with a business date in the range,
 * not DRAFT, not CANCELLED). Money figures use the daily close's rule: a payment, undo,
 * correction or refund belongs to its journal's business date, recorded before the end of
 * the range and not after now. No sale presses use the close's window (cutoff to cutoff).
 * Staff-typed reasons are read only to match them against the fixed buttons; they never
 * leave this file.
 */
export class OperationsReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: { from: string; to: string },
    now: Date,
  ): Promise<OperationsReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const report = await this.read(trx, locationId, range, now);
        // Wave 16 (w53): the headline figures against the days before, in the same snapshot.
        const previous = previousRangeOf(range);
        const before = await this.read(trx, locationId, previous, now);
        return { ...report, comparison: compareOperations(report, before, previous) };
      });
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: { from: string; to: string },
    now: Date,
  ): Promise<OperationsReport> {
    await sql`SET TRANSACTION READ ONLY`.execute(trx);
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const timeZone = location.timezone;
    const start = zonedInstant(range.from, location.business_day_cutoff, timeZone);
    const end = zonedInstant(addDays(range.to, 1), location.business_day_cutoff, timeZone);
    const asOf = new Date(Math.min(now.getTime(), end.getTime() - 1));
    const n = (v: string | number | null | undefined): number => Number(v ?? 0);

    const rows = new Map<string, OperationsEmployeeRow>();
    const row = (employeeId: string | null, channel: Channel | null): OperationsEmployeeRow => {
      const kind =
        employeeId !== null
          ? 'EMPLOYEE'
          : channel !== null && isSelfServiceChannel(channel)
            ? 'CHANNEL'
            : 'UNRECORDED';
      const id =
        kind === 'EMPLOYEE'
          ? (employeeId ?? '')
          : kind === 'CHANNEL'
            ? (channel ?? '')
            : 'UNRECORDED';
      let r = rows.get(`${kind}:${id}`);
      if (r === undefined) {
        r = {
          id,
          kind,
          name:
            kind === 'CHANNEL' && channel !== null && isSelfServiceChannel(channel)
              ? CHANNEL_ROW_NAMES[channel]
              : UNRECORDED_ROW_NAME,
          ...zeroTotals(),
        };
        rows.set(`${kind}:${id}`, r);
      }
      return r;
    };

    // ---- Orders (business date) -------------------------------------------------------
    const counted = sql`
      SELECT o.id, o.channel, o.created_employee_id, o.subtotal_cents, o.discount_cents
      FROM orders o
      WHERE o.location_id = ${locationId}
        AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')`;

    const taken = await sql<{
      channel: Channel;
      employee_id: string | null;
      orders: string;
      net: string | null;
      gross: string | null;
      discount: string | null;
    }>`
      WITH c AS (${counted})
      SELECT c.channel,
             CASE WHEN c.channel IN ('WEB', 'AI_PHONE', 'MARKETPLACE') THEN NULL
                  ELSE COALESCE(sub.employee_id, c.created_employee_id) END AS employee_id,
             count(*) AS orders,
             sum(c.subtotal_cents - c.discount_cents) AS net,
             sum(c.subtotal_cents) AS gross,
             sum(c.discount_cents) AS discount
      FROM c
      LEFT JOIN LATERAL (
        SELECT e.employee_id FROM order_events e
        WHERE e.order_id = c.id AND e.location_id = ${locationId} AND e.type = 'OrderSubmitted'
        ORDER BY e.seq LIMIT 1) sub ON true
      GROUP BY 1, 2`.execute(trx);
    let grossCents = 0,
      discountTotalCents = 0;
    for (const t of taken.rows) {
      const r = row(t.employee_id, t.channel);
      r.orders += n(t.orders);
      r.netCents += n(t.net);
      grossCents += n(t.gross);
      discountTotalCents += n(t.discount);
    }

    const adjustments = await sql<{
      kind: string;
      channel: Channel;
      employee_id: string | null;
      uses: string;
      cents: string;
    }>`
      WITH c AS (${counted})
      SELECT a.kind, c.channel,
             CASE WHEN a.kind = 'MANUAL' THEN COALESCE(applied.employee_id, c.created_employee_id)
             END AS employee_id,
             count(*) AS uses, -sum(a.cents) AS cents
      FROM c JOIN order_adjustments a ON a.order_id = c.id
      LEFT JOIN LATERAL (
        SELECT e.employee_id FROM order_events e
        WHERE e.order_id = c.id AND e.location_id = ${locationId}
          AND e.type = 'AdjustmentApplied' AND e.payload->'adjustment'->>'kind' = 'MANUAL'
        ORDER BY e.seq DESC LIMIT 1) applied ON a.kind = 'MANUAL'
      WHERE a.cents < 0 AND a.kind IN ('MANUAL', 'COUPON')
      GROUP BY 1, 2, 3`.execute(trx);
    const manual = { count: 0, cents: 0 },
      coupons = { count: 0, cents: 0 };
    for (const a of adjustments.rows) {
      if (a.kind === 'COUPON') {
        coupons.count += n(a.uses);
        coupons.cents += n(a.cents);
        continue;
      }
      manual.count += n(a.uses);
      manual.cents += n(a.cents);
      const r = row(a.employee_id, a.channel);
      r.discountCount += n(a.uses);
      r.discountCents += n(a.cents);
    }

    // A draft thrown away never took a business date, so it is not here.
    const sent = await trx
      .selectFrom('orders')
      .select(sql<string>`count(*)::text`.as('count'))
      .where('location_id', '=', locationId)
      .where(sql<boolean>`business_date BETWEEN ${range.from}::date AND ${range.to}::date`)
      .where('fulfillment_status', '<>', 'DRAFT')
      .executeTakeFirstOrThrow();
    const cancelled = await sql<{
      channel: Channel;
      employee_id: string | null;
      reason: string | null;
      after_sale: boolean | null;
      total: string | null;
    }>`
      SELECT o.channel, last.employee_id, last.reason, last.after_sale, o.total_cents AS total
      FROM orders o
      LEFT JOIN LATERAL (
        SELECT e.employee_id, e.payload->>'reason' AS reason,
               e.type = 'OrderCancelledAfterSale' AS after_sale
        FROM order_events e
        WHERE e.order_id = o.id AND e.location_id = ${locationId}
          AND e.type IN ('OrderCancelled', 'OrderCancelledAfterSale')
        ORDER BY e.seq DESC LIMIT 1) last ON true
      WHERE o.location_id = ${locationId}
        AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND o.fulfillment_status = 'CANCELLED'`.execute(trx);
    const cancelReasons = new Reasons();
    for (const c of cancelled.rows) {
      const cents = n(c.total);
      // Q-81: a manager's cancel after the food left or was finished reads apart from a void.
      cancelReasons.add(
        c.after_sale === true
          ? `${AFTER_SALE_PREFIX}${fixedLabel(c.reason, AFTER_SALE_REASON_LABELS)}`
          : fixedLabel(c.reason, CANCEL_REASON_LABELS),
        cents,
      );
      const r = row(c.employee_id, c.channel);
      r.cancelledCount += 1;
      r.cancelledCents += cents;
    }

    // ---- Money (journal business date, as the daily close) ----------------------------
    const inRange = sql<boolean>`j.business_date BETWEEN ${range.from}::date AND ${range.to}::date
      AND j.recorded_at <= ${asOf} AND j.recorded_at < ${end}`;
    const tenders = new Map<OperationsTender, { count: number; cents: number }>();
    const tender = (t: OperationsTender) => {
      let v = tenders.get(t);
      if (v === undefined) {
        v = { count: 0, cents: 0 };
        tenders.set(t, v);
      }
      return v;
    };
    let tipCents = 0;

    const payments = await sql<{
      tender_type: string;
      environment: string | null;
      undo: boolean;
      actor_id: string | null;
      reason: string | null;
      count: string;
      amount: string;
      tip: string;
    }>`
      SELECT p.tender_type, p.provider_environment AS environment,
             (p.reverses_payment_id IS NOT NULL) AS undo,
             CASE WHEN p.reverses_payment_id IS NOT NULL THEN c.actor_id END AS actor_id,
             CASE WHEN p.reverses_payment_id IS NOT NULL THEN c.request->>'reason' END AS reason,
             count(*) AS count, sum(p.amount_cents) AS amount, sum(p.tip_cents) AS tip
      FROM payments p
      JOIN journal_transactions j ON j.id = p.journal_id
      JOIN money_commands c ON c.id = p.command_id
      WHERE p.location_id = ${locationId} AND ${inRange}
      GROUP BY 1, 2, 3, 4, 5`.execute(trx);
    const undoReasons = new Map<TenderUndoReason, { count: number; cents: number }>();
    let undoneCount = 0,
      undoneCents = 0;
    for (const p of payments.rows) {
      const t = tenderOf(p.tender_type, p.environment);
      if (t === null) continue; // a test card is not money
      const v = tender(t);
      v.cents += n(p.amount);
      tipCents += n(p.tip);
      if (!p.undo) {
        v.count += n(p.count);
        continue;
      }
      const cents = -n(p.amount);
      undoneCount += n(p.count);
      undoneCents += cents;
      const reason = undoReasonOf(p.reason);
      const u = undoReasons.get(reason) ?? { count: 0, cents: 0 };
      u.count += n(p.count);
      u.cents += cents;
      undoReasons.set(reason, u);
      const r = row(p.actor_id, null);
      r.undoneCount += n(p.count);
      r.undoneCents += cents;
    }

    // A correction moves the whole payment from one tender to the other, on its own day.
    const corrections = await sql<{ from_tender: string; to_tender: string; amount: string }>`
      SELECT c.from_tender, c.to_tender, sum(c.amount_cents) AS amount
      FROM tender_corrections c JOIN journal_transactions j ON j.id = c.journal_id
      WHERE c.location_id = ${locationId} AND ${inRange}
      GROUP BY 1, 2`.execute(trx);
    for (const c of corrections.rows) {
      tender(c.from_tender === 'CASH' ? 'CASH' : 'CREDIT').cents -= n(c.amount);
      tender(c.to_tender === 'CASH' ? 'CASH' : 'CREDIT').cents += n(c.amount);
    }

    const refundReasons = new Reasons();
    const refundTenders = new Map<OperationsTender, { count: number; cents: number }>();
    let refundCount = 0,
      refundCents = 0;
    const refund = (t: OperationsTender, label: string, actor: string, cents: number) => {
      tender(t).cents -= cents;
      refundCount += 1;
      refundCents += cents;
      refundReasons.add(label, cents);
      const v = refundTenders.get(t) ?? { count: 0, cents: 0 };
      v.count += 1;
      v.cents += cents;
      refundTenders.set(t, v);
      const r = row(actor, null);
      r.refundCount += 1;
      r.refundCents += cents;
    };
    const recorded = await sql<{
      tender: 'CASH' | 'CREDIT';
      amount: number;
      actor_id: string;
      reason: string | null;
    }>`
      SELECT r.tender, r.amount_cents AS amount, c.actor_id, c.request->>'reason' AS reason
      FROM tender_refunds r
      JOIN journal_transactions j ON j.id = r.journal_id
      JOIN money_commands c ON c.id = r.command_id
      WHERE r.location_id = ${locationId} AND ${inRange}`.execute(trx);
    for (const r of recorded.rows)
      refund(
        r.tender,
        fixedLabel(r.reason, RECORDED_REFUND_REASON_LABELS),
        r.actor_id,
        n(r.amount),
      );
    const card = await sql<{
      amount: number;
      reason: keyof typeof CARD_REFUND_REASON_LABELS;
      requested_by: string;
      tender_type: string;
      environment: string | null;
    }>`
      SELECT r.amount_cents AS amount, r.reason, r.requested_by,
             p.tender_type, p.provider_environment AS environment
      FROM card_refunds r
      JOIN payments p ON p.id = r.payment_id
      JOIN journal_transactions j ON j.id = r.journal_id
      WHERE r.location_id = ${locationId} AND r.state = 'SUCCEEDED' AND ${inRange}`.execute(trx);
    for (const r of card.rows) {
      const t = tenderOf(r.tender_type, r.environment);
      if (t === null) continue;
      refund(t, CARD_REFUND_REASON_LABELS[r.reason], r.requested_by, n(r.amount));
    }

    const noSales = await trx
      .selectFrom('drawer_opens')
      .select(['employee_id', sql<string>`count(*)::text`.as('count')])
      .where('location_id', '=', locationId)
      .where('reason', '=', 'NO_SALE')
      .where('requested_at', '>=', start)
      .where('requested_at', '<', end)
      .where('requested_at', '<=', asOf)
      .groupBy('employee_id')
      .execute();
    let noSaleCount = 0;
    for (const s of noSales) {
      row(s.employee_id, null).noSaleCount += n(s.count);
      noSaleCount += n(s.count);
    }

    // ---- Names, averages, totals ------------------------------------------------------
    const ids = [...rows.values()].filter((r) => r.kind === 'EMPLOYEE').map((r) => r.id);
    // Display name only: no other employee data in this report.
    const names = new Map(
      (ids.length === 0
        ? []
        : await trx
            .selectFrom('employees')
            .select(['id', 'display_name'])
            .where('location_id', '=', locationId)
            .where('id', 'in', ids)
            .execute()
      ).map((e) => [e.id, e.display_name]),
    );
    const employees = [...rows.values()]
      .map((r) => ({
        ...r,
        name: r.kind === 'EMPLOYEE' ? (names.get(r.id) ?? 'Unknown employee') : r.name,
        averageCents: r.orders === 0 ? 0 : roundHalfUp(r.netCents, r.orders),
      }))
      .sort(
        (a, b) => b.netCents - a.netCents || b.orders - a.orders || a.name.localeCompare(b.name),
      );
    const employeeTotals = zeroTotals();
    for (const r of employees)
      for (const key of Object.keys(employeeTotals) as (keyof OperationsEmployeeTotals)[])
        if (key !== 'averageCents') employeeTotals[key] += r[key];
    employeeTotals.averageCents =
      employeeTotals.orders === 0 ? 0 : roundHalfUp(employeeTotals.netCents, employeeTotals.orders);

    // The contract's own order: Cash, Credit, Online, Customer credit (ADR-0019), Card reader.
    const order: readonly OperationsTender[] = OperationsTenderSchema.options;
    const tenderRows = order
      .map((t) => ({ tender: t, ...(tenders.get(t) ?? { count: 0, cents: 0 }) }))
      .filter(
        (t) => t.tender === 'CASH' || t.tender === 'CREDIT' || t.count !== 0 || t.cents !== 0,
      );
    const tenderCents = tenderRows.reduce((s, t) => s + t.cents, 0);
    const sentOrders = n(sent.count);

    return OperationsReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: now.toISOString(),
      employees,
      employeeTotals,
      cancellations: {
        count: cancelled.rows.length,
        cents: cancelReasons.cents(),
        sentOrders,
        shareBps: sentOrders === 0 ? 0 : roundHalfUp(cancelled.rows.length * 10_000, sentOrders),
        byReason: cancelReasons.rows(),
      },
      undone: {
        count: undoneCount,
        cents: undoneCents,
        byReason: [...undoReasons]
          .map(([reason, v]) => ({ reason, label: UNDO_REASON_LABELS[reason], ...v }))
          .sort((a, b) => b.count - a.count || b.cents - a.cents || a.label.localeCompare(b.label)),
      },
      refunds: {
        count: refundCount,
        cents: refundCents,
        byReason: refundReasons.rows(),
        byTender: order.flatMap((t) => {
          const v = refundTenders.get(t);
          return v === undefined ? [] : [{ tender: t, ...v }];
        }),
      },
      tenders: {
        rows: tenderRows.map((t) => ({
          ...t,
          shareBps: tenderCents <= 0 ? 0 : roundHalfUp(t.cents * 10_000, tenderCents),
        })),
        cents: tenderCents,
        tipCents,
      },
      discounts: {
        manual,
        coupons,
        totalCents: discountTotalCents,
        grossCents,
        shareBps: grossCents <= 0 ? 0 : roundHalfUp(discountTotalCents * 10_000, grossCents),
      },
      noSaleCount,
    });
  }
}

function zeroTotals(): OperationsEmployeeTotals {
  return {
    orders: 0,
    netCents: 0,
    averageCents: 0,
    discountCount: 0,
    discountCents: 0,
    cancelledCount: 0,
    cancelledCents: 0,
    undoneCount: 0,
    undoneCents: 0,
    refundCount: 0,
    refundCents: 0,
    noSaleCount: 0,
  };
}

/** The tender as the daily close groups it; null for a test card (not money). */
function tenderOf(kind: string, environment: string | null): OperationsTender | null {
  if (environment === 'TEST') return null;
  if (kind === 'CASH') return 'CASH';
  if (kind === 'CARD_EXTERNAL') return 'CREDIT';
  // ADR-0019: credit on a customer's file; its own row, never a card.
  if (kind === 'CUSTOMER_CREDIT') return 'CUSTOMER_CREDIT';
  return 'CARD_READER';
}

function undoReasonOf(reason: string | null): TenderUndoReason {
  return reason === 'NOT_PAID' || reason === 'MONEY_RETURNED' ? reason : 'WRONG_BUTTON';
}

/**
 * The "Cancel order (manager)" buttons on the POS Orders board (apps/pos CancelAfterSale).
 * Kept here until the contracts list them beside CANCEL_REASON_LABELS. Any other text: Other.
 */
const AFTER_SALE_REASON_LABELS = [
  'Customer complaint',
  'Wrong order',
  'Never delivered',
  'Entered by mistake',
] as const;
const AFTER_SALE_PREFIX = 'After the sale: ';

/** A fixed button's label as staff saw it; anything typed is "Other" (never shown). */
function fixedLabel(reason: string | null, labels: readonly string[]): string {
  const trimmed = reason?.trim() ?? '';
  return labels.find((l) => l.toLowerCase() === trimmed.toLowerCase()) ?? OTHER_REASON_LABEL;
}

class Reasons {
  private readonly map = new Map<string, { count: number; cents: number }>();
  add(label: string, cents: number) {
    const v = this.map.get(label) ?? { count: 0, cents: 0 };
    v.count += 1;
    v.cents += cents;
    this.map.set(label, v);
  }
  cents() {
    return [...this.map.values()].reduce((s, v) => s + v.cents, 0);
  }
  rows() {
    return [...this.map]
      .map(([label, v]) => ({ label, ...v }))
      .sort((a, b) => b.count - a.count || b.cents - a.cents || a.label.localeCompare(b.label));
  }
}

/** a / b rounded half away from zero, in integers (b > 0). */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
