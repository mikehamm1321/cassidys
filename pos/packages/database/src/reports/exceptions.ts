import { sql, type Transaction } from 'kysely';
import {
  CARD_REFUND_REASON_LABELS,
  CHANNEL_ROW_NAMES,
  EXCEPTIONS_FLAG_MEDIAN_MULTIPLE,
  EXCEPTIONS_FLAG_MIN_EVENTS,
  EXCEPTIONS_MEDIAN_MIN_ORDERS,
  EXCEPTIONS_ROW_LIMIT,
  ExceptionKindSchema,
  ExceptionsReportSchema,
  OTHER_REASON_LABEL,
  PermissionSchema,
  RECORDED_REFUND_REASON_LABELS,
  UNDO_REASON_LABELS,
  UNRECORDED_ROW_NAME,
  isSelfServiceChannel,
  overrideActionLabel,
  type ExceptionEmployee,
  type ExceptionKind,
  type ExceptionMedian,
  type ExceptionPerson,
  type ExceptionRow,
  type ExceptionsReport,
  type Permission,
} from '@cassidys/contracts';
import { addDays, businessDate, zonedInstant } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';

type Trx = Transaction<Database>;
type Channel = Parameters<typeof isSelfServiceChannel>[0];

/**
 * RPT-R4 (G6): the Exceptions report. Events a manager may want to look at, listed by kind
 * and time, with each employee's rate per 100 orders against the shop's median. Every row
 * is "to review", never a finding. Strictly read-only: one repeatable-read snapshot, SELECTs
 * only. Nothing is inferred: each kind reads one thing the hub records (see
 * docs/specifications/EXCEPTIONS_REPORT.md).
 *
 * Day rules, as the operations report: order kinds (changed after the kitchen got it,
 * discount after payment, cancelled after the sale) follow the order's business date; money
 * kinds (payment undone, tender corrected, refunds) follow their journal's business date,
 * recorded before the end of the range and not after now; No Sale and approvals follow the
 * time they happened, inside the business days' window (cutoff to cutoff).
 *
 * Attribution is copied from the operations report (`reports/operations.ts`, not imported:
 * another change is in flight there). Staff-typed reasons are read only to match them
 * against the fixed buttons; they never leave this file.
 */
export class ExceptionsReportStore {
  constructor(
    private readonly db: Db,
    private readonly options: { rowLimit?: number } = {},
  ) {}

  async report(
    locationId: string,
    range: { from: string; to: string },
    now: Date,
  ): Promise<ExceptionsReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute((trx) => this.read(trx, locationId, range, now));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: { from: string; to: string },
    now: Date,
  ): Promise<ExceptionsReport> {
    await sql`SET TRANSACTION READ ONLY`.execute(trx);
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const timeZone = location.timezone;
    const cutoff = location.business_day_cutoff;
    const start = zonedInstant(range.from, cutoff, timeZone);
    const end = zonedInstant(addDays(range.to, 1), cutoff, timeZone);
    const asOf = new Date(Math.min(now.getTime(), end.getTime() - 1));
    const n = (v: string | number | null | undefined): number => Number(v ?? 0);
    const dayOf = (at: Date) => businessDate(at, timeZone, cutoff);
    const inDates = sql<boolean>`o.business_date BETWEEN ${range.from}::date AND ${range.to}::date`;
    const inMoneyDays = sql<boolean>`j.business_date BETWEEN ${range.from}::date AND ${range.to}::date
      AND j.recorded_at <= ${asOf} AND j.recorded_at < ${end}`;

    const found: Found[] = [];

    // ---- Orders taken (the sales report's count; the operations report's attribution) ----
    const taken = await sql<{ channel: Channel; employee_id: string | null; orders: string }>`
      WITH c AS (
        SELECT o.id, o.channel, o.created_employee_id
        FROM orders o
        WHERE o.location_id = ${locationId} AND ${inDates}
          AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED'))
      SELECT c.channel,
             CASE WHEN c.channel IN ('WEB', 'AI_PHONE', 'MARKETPLACE') THEN NULL
                  ELSE COALESCE(sub.employee_id, c.created_employee_id) END AS employee_id,
             count(*) AS orders
      FROM c
      LEFT JOIN LATERAL (
        SELECT e.employee_id FROM order_events e
        WHERE e.order_id = c.id AND e.location_id = ${locationId} AND e.type = 'OrderSubmitted'
        ORDER BY e.seq LIMIT 1) sub ON true
      GROUP BY 1, 2`.execute(trx);

    // ---- 1. Changed after the kitchen got it -------------------------------------------
    // A revision after the order's first OrderFired whose priced lines lost a line or a
    // quantity against the revision just before it. An addition alone is not listed; a
    // cancellation is not a change (it is the cancel kinds' business).
    const changed = await sql<{
      order_id: string;
      channel: Channel;
      display_number: number | null;
      business_date: string;
      revision: number;
      employee_id: string | null;
      at: Date;
      taken_off: string;
      removed: string;
      lowered: string;
    }>`
      WITH fired AS (
        SELECT o.id, o.channel, o.display_number, o.business_date::text AS business_date,
               min(e.revision) AS fired_revision
        FROM orders o
        JOIN order_events e
          ON e.order_id = o.id AND e.location_id = ${locationId} AND e.type = 'OrderFired'
        WHERE o.location_id = ${locationId} AND ${inDates}
        GROUP BY o.id, o.channel, o.display_number, o.business_date)
      SELECT f.id AS order_id, f.channel, f.display_number, f.business_date, r.revision,
             r.employee_id, r.created_at AS at,
             (COALESCE((p.snapshot->'quote'->>'subtotalCents')::bigint, 0)
               - COALESCE((p.snapshot->'quote'->>'discountCents')::bigint, 0))
             - (COALESCE((r.snapshot->'quote'->>'subtotalCents')::bigint, 0)
               - COALESCE((r.snapshot->'quote'->>'discountCents')::bigint, 0)) AS taken_off,
             ch.removed, ch.lowered
      FROM fired f
      JOIN order_revisions r ON r.order_id = f.id AND r.revision > f.fired_revision
      JOIN order_revisions p ON p.order_id = f.id AND p.revision = r.revision - 1
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE cur.line IS NULL) AS removed,
               count(*) FILTER (WHERE cur.line IS NOT NULL
                 AND (cur.line->>'quantity')::int < (pl->>'quantity')::int) AS lowered
        FROM jsonb_array_elements(COALESCE(p.snapshot->'quote'->'lines', '[]'::jsonb)) pl
        LEFT JOIN LATERAL (
          SELECT rl AS line
          FROM jsonb_array_elements(COALESCE(r.snapshot->'quote'->'lines', '[]'::jsonb)) rl
          WHERE rl->>'lineId' = pl->>'lineId' LIMIT 1) cur ON true) ch
      WHERE (ch.removed > 0 OR ch.lowered > 0)
        AND r.snapshot->>'fulfillmentStatus' <> 'CANCELLED'`.execute(trx);
    for (const c of changed.rows) {
      const removed = n(c.removed) > 0,
        lowered = n(c.lowered) > 0;
      found.push({
        kind: 'CHANGED_AFTER_KITCHEN',
        at: new Date(c.at),
        businessDate: c.business_date,
        orderId: c.order_id,
        orderNumber: c.display_number,
        employeeId: c.employee_id,
        channel: c.channel,
        amountCents: n(c.taken_off),
        reason: null,
        detail:
          removed && lowered
            ? 'Line removed and quantity lowered'
            : removed
              ? 'Line removed'
              : 'Quantity lowered',
        action: null,
        approvedById: null,
        tie: `${c.order_id}:${String(c.revision)}`,
      });
    }

    // ---- 2. Discount after payment -----------------------------------------------------
    // A revision with a staff discount (AdjustmentApplied: coupon or manual) that raised the
    // order's discount, written after any payment was recorded on the order (the hub refuses
    // a new total while a payment stands, so this is a payment undone, then a discount).
    const discounted = await sql<{
      order_id: string;
      channel: Channel;
      display_number: number | null;
      business_date: string;
      revision: number;
      employee_id: string | null;
      at: Date;
      raised: string;
      kinds: string[];
    }>`
      SELECT o.id AS order_id, o.channel, o.display_number, o.business_date::text AS business_date,
             r.revision, r.employee_id, r.created_at AS at,
             COALESCE((r.snapshot->'quote'->>'discountCents')::bigint, 0)
               - COALESCE((p.snapshot->'quote'->>'discountCents')::bigint, 0) AS raised,
             applied.kinds
      FROM orders o
      JOIN order_revisions r ON r.order_id = o.id
      JOIN order_revisions p ON p.order_id = o.id AND p.revision = r.revision - 1
      JOIN LATERAL (
        SELECT array_agg(DISTINCT e.payload->'adjustment'->>'kind') AS kinds
        FROM order_events e
        WHERE e.order_id = o.id AND e.location_id = ${locationId}
          AND e.revision = r.revision AND e.type = 'AdjustmentApplied') applied
        ON applied.kinds IS NOT NULL
      WHERE o.location_id = ${locationId} AND ${inDates}
        AND o.fulfillment_status <> 'DRAFT'
        AND COALESCE((r.snapshot->'quote'->>'discountCents')::bigint, 0)
          > COALESCE((p.snapshot->'quote'->>'discountCents')::bigint, 0)
        AND EXISTS (
          SELECT 1 FROM order_events e
          WHERE e.order_id = o.id AND e.location_id = ${locationId} AND e.revision < r.revision
            AND e.type IN ('OrderCashCaptured', 'OrderCardCaptured', 'OrderExternalCardRecorded',
                           'OrderCustomerCreditRecorded'))`.execute(trx);
    for (const d of discounted.rows) {
      const manual = d.kinds.includes('MANUAL'),
        coupon = d.kinds.includes('COUPON');
      found.push({
        kind: 'DISCOUNT_AFTER_PAYMENT',
        at: new Date(d.at),
        businessDate: d.business_date,
        orderId: d.order_id,
        orderNumber: d.display_number,
        employeeId: d.employee_id,
        channel: d.channel,
        amountCents: n(d.raised),
        // A manual discount's reason is typed (the POS has no fixed discount reasons): Other.
        reason: manual ? OTHER_REASON_LABEL : null,
        detail:
          manual && coupon ? 'Coupon and manual discount' : manual ? 'Manual discount' : 'Coupon',
        action: null,
        approvedById: null,
        tie: `${d.order_id}:${String(d.revision)}`,
      });
    }

    // ---- 3. Payment undone -------------------------------------------------------------
    const undone = await sql<{
      id: string;
      order_id: string;
      display_number: number | null;
      business_date: string;
      at: Date;
      actor_id: string;
      reason: string | null;
      cents: string;
      tender_type: string;
      environment: string | null;
    }>`
      SELECT p.id, p.order_id, o.display_number, j.business_date::text AS business_date,
             j.recorded_at AS at, c.actor_id, c.request->>'reason' AS reason,
             -p.amount_cents AS cents, p.tender_type, p.provider_environment AS environment
      FROM payments p
      JOIN journal_transactions j ON j.id = p.journal_id
      JOIN money_commands c ON c.id = p.command_id
      JOIN orders o ON o.id = p.order_id
      WHERE p.location_id = ${locationId} AND p.reverses_payment_id IS NOT NULL
        AND ${inMoneyDays}`.execute(trx);
    for (const u of undone.rows) {
      const tender = tenderName(u.tender_type, u.environment);
      if (tender === null) continue; // a test card is not money
      found.push({
        kind: 'PAYMENT_UNDONE',
        at: new Date(u.at),
        businessDate: u.business_date,
        orderId: u.order_id,
        orderNumber: u.display_number,
        employeeId: u.actor_id,
        channel: null,
        amountCents: n(u.cents),
        reason: undoLabel(u.reason),
        detail: tender,
        action: null,
        approvedById: null,
        tie: u.id,
      });
    }

    // ---- 4. Tender corrected -----------------------------------------------------------
    const corrected = await sql<{
      id: string;
      order_id: string;
      display_number: number | null;
      business_date: string;
      at: Date;
      actor_id: string;
      amount: number;
      from_tender: string;
      to_tender: string;
    }>`
      SELECT t.id, t.order_id, o.display_number, j.business_date::text AS business_date,
             j.recorded_at AS at, c.actor_id, t.amount_cents AS amount, t.from_tender, t.to_tender
      FROM tender_corrections t
      JOIN journal_transactions j ON j.id = t.journal_id
      JOIN money_commands c ON c.id = t.command_id
      JOIN orders o ON o.id = t.order_id
      WHERE t.location_id = ${locationId} AND ${inMoneyDays}`.execute(trx);
    for (const t of corrected.rows)
      found.push({
        kind: 'TENDER_CORRECTED',
        at: new Date(t.at),
        businessDate: t.business_date,
        orderId: t.order_id,
        orderNumber: t.display_number,
        employeeId: t.actor_id,
        channel: null,
        amountCents: n(t.amount),
        // The correction's reason is always typed (no fixed buttons): Other, never the text.
        reason: OTHER_REASON_LABEL,
        detail: `${recordedTenderName(t.from_tender)} to ${recordedTenderName(t.to_tender)}`,
        action: null,
        approvedById: null,
        tie: t.id,
      });

    // ---- 5. Cancelled after the sale (Q-81) --------------------------------------------
    const cancelled = await sql<{
      order_id: string;
      channel: Channel;
      display_number: number | null;
      business_date: string;
      total: string | null;
      employee_id: string | null;
      reason: string | null;
      from_status: string | null;
      approved_by: string | null;
      at: Date;
    }>`
      SELECT o.id AS order_id, o.channel, o.display_number, o.business_date::text AS business_date,
             o.total_cents AS total, last.employee_id, last.reason, last.from_status,
             last.approved_by, last.at
      FROM orders o
      JOIN LATERAL (
        SELECT e.type, e.employee_id, e.payload->>'reason' AS reason,
               e.payload->>'from' AS from_status, e.payload->>'approvedBy' AS approved_by,
               e.recorded_at AS at
        FROM order_events e
        WHERE e.order_id = o.id AND e.location_id = ${locationId}
          AND e.type IN ('OrderCancelled', 'OrderCancelledAfterSale')
        ORDER BY e.seq DESC LIMIT 1) last ON last.type = 'OrderCancelledAfterSale'
      WHERE o.location_id = ${locationId} AND ${inDates}
        AND o.fulfillment_status = 'CANCELLED'`.execute(trx);
    for (const c of cancelled.rows)
      found.push({
        kind: 'CANCELLED_AFTER_SALE',
        at: new Date(c.at),
        businessDate: c.business_date,
        orderId: c.order_id,
        orderNumber: c.display_number,
        employeeId: c.employee_id,
        channel: c.channel,
        amountCents: n(c.total),
        reason: fixedLabel(c.reason, AFTER_SALE_REASON_LABELS),
        detail: c.from_status === null ? null : (AFTER_SALE_FROM[c.from_status] ?? null),
        action: null,
        approvedById: c.approved_by,
        tie: c.order_id,
      });

    // ---- 6. Refunds (recorded on counter payments, and confirmed card refunds) ---------
    const recorded = await sql<{
      id: string;
      order_id: string;
      display_number: number | null;
      business_date: string;
      at: Date;
      tender: 'CASH' | 'CREDIT';
      amount: number;
      actor_id: string;
      reason: string | null;
    }>`
      SELECT r.id, r.order_id, o.display_number, j.business_date::text AS business_date,
             j.recorded_at AS at, r.tender, r.amount_cents AS amount, c.actor_id,
             c.request->>'reason' AS reason
      FROM tender_refunds r
      JOIN journal_transactions j ON j.id = r.journal_id
      JOIN money_commands c ON c.id = r.command_id
      JOIN orders o ON o.id = r.order_id
      WHERE r.location_id = ${locationId} AND ${inMoneyDays}`.execute(trx);
    for (const r of recorded.rows)
      found.push({
        kind: 'REFUND',
        at: new Date(r.at),
        businessDate: r.business_date,
        orderId: r.order_id,
        orderNumber: r.display_number,
        employeeId: r.actor_id,
        channel: null,
        amountCents: n(r.amount),
        reason: fixedLabel(r.reason, RECORDED_REFUND_REASON_LABELS),
        detail: recordedTenderName(r.tender),
        action: null,
        approvedById: null,
        tie: r.id,
      });
    const card = await sql<{
      id: string;
      order_id: string;
      display_number: number | null;
      business_date: string;
      at: Date;
      amount: number;
      reason: keyof typeof CARD_REFUND_REASON_LABELS;
      requested_by: string;
      approved_by: string;
      tender_type: string;
      environment: string | null;
    }>`
      SELECT r.id, r.order_id, o.display_number, j.business_date::text AS business_date,
             j.recorded_at AS at, r.amount_cents AS amount, r.reason, r.requested_by,
             r.approved_by, p.tender_type, p.provider_environment AS environment
      FROM card_refunds r
      JOIN payments p ON p.id = r.payment_id
      JOIN journal_transactions j ON j.id = r.journal_id
      JOIN orders o ON o.id = r.order_id
      WHERE r.location_id = ${locationId} AND r.state = 'SUCCEEDED' AND ${inMoneyDays}`.execute(
      trx,
    );
    for (const r of card.rows) {
      const tender = tenderName(r.tender_type, r.environment);
      if (tender === null) continue; // a test card is not money
      found.push({
        kind: 'REFUND',
        at: new Date(r.at),
        businessDate: r.business_date,
        orderId: r.order_id,
        orderNumber: r.display_number,
        employeeId: r.requested_by,
        channel: null,
        amountCents: n(r.amount),
        // A fixed list on the refund sheet; the note typed with it is never read.
        reason: CARD_REFUND_REASON_LABELS[r.reason],
        detail: tender,
        action: null,
        approvedById: r.approved_by,
        tie: r.id,
      });
    }

    // ---- 7. No Sale --------------------------------------------------------------------
    const noSales = await trx
      .selectFrom('drawer_opens')
      .select(['id', 'employee_id', 'approved_by_employee_id', 'note', 'requested_at'])
      .where('location_id', '=', locationId)
      .where('reason', '=', 'NO_SALE')
      .where('requested_at', '>=', start)
      .where('requested_at', '<', end)
      .where('requested_at', '<=', asOf)
      .execute();
    for (const s of noSales) {
      const at = new Date(s.requested_at);
      found.push({
        kind: 'NO_SALE',
        at,
        businessDate: dayOf(at),
        orderId: null,
        orderNumber: null,
        employeeId: s.employee_id,
        channel: null,
        amountCents: null,
        // A note is typed: Other, never the text. No note: no reason recorded.
        reason: s.note === null || s.note.trim() === '' ? null : OTHER_REASON_LABEL,
        detail: null,
        action: null,
        approvedById: s.approved_by_employee_id,
        tie: s.id,
      });
    }

    // ---- 8. Manager approvals used -----------------------------------------------------
    // Spent approvals only (consumed_at), by the time they were spent. The one who asked is
    // the session that requested it; the order is the one the hub's audit row names (an
    // order change) or the card refund it approved. The approval's own text is not shown.
    const overrides = await sql<{
      id: string;
      permission: string;
      approved_by: string;
      requester: string | null;
      at: Date;
      order_id: string | null;
      display_number: number | null;
    }>`
      WITH spent AS (
        SELECT mo.id, mo.permission, mo.approved_by_employee_id, mo.requested_by_session_id,
               mo.consumed_at
        FROM manager_overrides mo
        WHERE mo.location_id = ${locationId} AND mo.consumed_at IS NOT NULL
          AND mo.consumed_at >= ${start} AND mo.consumed_at < ${end}
          AND mo.consumed_at <= ${asOf}),
      on_order AS (
        SELECT DISTINCT ON (a.details->>'overrideId') a.details->>'overrideId' AS override_id,
               a.target_id
        FROM audit_logs a
        WHERE a.location_id = ${locationId} AND a.action = 'MANAGER_OVERRIDE_USED'
          AND a.target_type = 'order'
          AND a.details->>'overrideId' IN (SELECT id::text FROM spent)
        ORDER BY a.details->>'overrideId', a.occurred_at)
      SELECT s.id, s.permission, s.approved_by_employee_id AS approved_by,
             ss.employee_id AS requester, s.consumed_at AS at,
             COALESCE(oa.id, oc.id) AS order_id,
             COALESCE(oa.display_number, oc.display_number) AS display_number
      FROM spent s
      LEFT JOIN staff_sessions ss ON ss.id = s.requested_by_session_id
      LEFT JOIN on_order u ON u.override_id = s.id::text
      LEFT JOIN orders oa ON oa.id::text = u.target_id AND oa.location_id = ${locationId}
      LEFT JOIN LATERAL (
        SELECT o.id, o.display_number FROM card_refunds r JOIN orders o ON o.id = r.order_id
        WHERE r.override_id = s.id AND r.location_id = ${locationId} LIMIT 1) oc ON true`.execute(
      trx,
    );
    for (const o of overrides.rows) {
      const at = new Date(o.at);
      const permission = PermissionSchema.safeParse(o.permission);
      const action: Permission | null = permission.success ? permission.data : null;
      found.push({
        kind: 'MANAGER_OVERRIDE',
        at,
        businessDate: dayOf(at),
        orderId: o.order_id,
        orderNumber: o.display_number,
        employeeId: o.requester,
        channel: null,
        amountCents: null,
        reason: null,
        detail: action === null ? 'Other approval' : overrideActionLabel(action),
        action,
        approvedById: o.approved_by,
        tie: o.id,
      });
    }

    // ---- People, names, summary --------------------------------------------------------
    const people = new Map<string, Entry>();
    const entry = (employeeId: string | null, channel: Channel | null): Entry => {
      const person = personOf(employeeId, channel);
      const key = `${person.kind}:${person.id}`;
      let e = people.get(key);
      if (e === undefined) {
        e = { person, orders: 0, counts: {} };
        people.set(key, e);
      }
      return e;
    };
    for (const t of taken.rows) entry(t.employee_id, t.channel).orders += n(t.orders);
    for (const f of found) {
      const e = entry(f.employeeId, f.channel);
      e.counts[f.kind] = (e.counts[f.kind] ?? 0) + 1;
    }

    const ids = new Set<string>();
    for (const e of people.values()) if (e.person.kind === 'EMPLOYEE') ids.add(e.person.id);
    for (const f of found) if (f.approvedById !== null) ids.add(f.approvedById);
    // Display names only: no other employee data. An id that is not a uuid names nobody.
    const lookup = [...ids].filter((id) => UUID.test(id));
    const names = new Map(
      (lookup.length === 0
        ? []
        : await trx
            .selectFrom('employees')
            .select(['id', 'display_name'])
            .where('location_id', '=', locationId)
            .where('id', 'in', lookup)
            .execute()
      ).map((e) => [e.id, e.display_name]),
    );
    const nameOf = (id: string) => names.get(id) ?? UNKNOWN_EMPLOYEE;
    for (const e of people.values())
      if (e.person.kind === 'EMPLOYEE') e.person = { ...e.person, name: nameOf(e.person.id) };

    const order = ExceptionKindSchema.options;
    const sorted = found.sort(
      (a, b) =>
        order.indexOf(a.kind) - order.indexOf(b.kind) ||
        a.at.getTime() - b.at.getTime() ||
        (a.orderNumber ?? 0) - (b.orderNumber ?? 0) ||
        a.tie.localeCompare(b.tie),
    );
    const limit = this.options.rowLimit ?? EXCEPTIONS_ROW_LIMIT;
    const rows: ExceptionRow[] = sorted.slice(0, limit).map((f) => {
      const person = entry(f.employeeId, f.channel).person;
      return {
        kind: f.kind,
        at: f.at.toISOString(),
        businessDate: f.businessDate,
        orderId: f.orderId,
        orderNumber: f.orderNumber,
        employee: person,
        amountCents: f.amountCents,
        reason: f.reason,
        detail: f.detail,
        action: f.action,
        // Shown only when someone other than the row's employee approved it.
        approvedBy:
          f.approvedById === null || (person.kind === 'EMPLOYEE' && person.id === f.approvedById)
            ? null
            : nameOf(f.approvedById),
      };
    });

    const { employees, medians } = exceptionSummary([...people.values()]);
    return ExceptionsReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: now.toISOString(),
      label: 'TO_REVIEW',
      rows,
      truncated: sorted.length > rows.length,
      totalRows: sorted.length,
      totals: order.map((kind) => {
        const of = found.filter((f) => f.kind === kind);
        return {
          kind,
          count: of.length,
          amountCents: of.reduce((s, f) => s + (f.amountCents ?? 0), 0),
        };
      }),
      employees,
      medians,
      medianMinOrders: EXCEPTIONS_MEDIAN_MIN_ORDERS,
    });
  }
}

/** One event before it is named and sorted. */
interface Found {
  kind: ExceptionKind;
  at: Date;
  businessDate: string;
  orderId: string | null;
  orderNumber: number | null;
  employeeId: string | null;
  channel: Channel | null;
  amountCents: number | null;
  reason: string | null;
  detail: string | null;
  action: Permission | null;
  approvedById: string | null;
  /** A stable last sort key (event id, or order and revision). */
  tie: string;
}

/** A person (or channel) with the orders they took and their events by kind. */
export interface ExceptionSummaryEntry {
  person: ExceptionPerson;
  orders: number;
  counts: Partial<Record<ExceptionKind, number>>;
}
type Entry = ExceptionSummaryEntry;

const UNKNOWN_EMPLOYEE = 'Unknown employee';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** As the operations report: the employee; else the order's channel row; else "Not recorded". */
function personOf(employeeId: string | null, channel: Channel | null): ExceptionPerson {
  if (employeeId !== null) return { id: employeeId, kind: 'EMPLOYEE', name: UNKNOWN_EMPLOYEE };
  if (channel !== null && isSelfServiceChannel(channel))
    return { id: channel, kind: 'CHANNEL', name: CHANNEL_ROW_NAMES[channel] };
  return { id: 'UNRECORDED', kind: 'UNRECORDED', name: UNRECORDED_ROW_NAME };
}

/**
 * Rates and medians, exactly (integer arithmetic; shown rounded half up to hundredths).
 * - rate: events per 100 orders the row took; null when it took none;
 * - median: over EMPLOYEE rows with at least EXCEPTIONS_MEDIAN_MIN_ORDERS orders (zero rates
 *   included), the middle rate, or the mean of the middle two; null when nobody qualifies;
 * - aboveUsual: an EMPLOYEE row with a rate, at least EXCEPTIONS_FLAG_MIN_EVENTS events and
 *   a rate at least EXCEPTIONS_FLAG_MEDIAN_MULTIPLE times the median (a median of zero is
 *   met by any rate). Employees under the order minimum can be flagged; they only do not
 *   move the median.
 */
export function exceptionSummary(entries: readonly ExceptionSummaryEntry[]): {
  employees: ExceptionEmployee[];
  medians: ExceptionMedian[];
} {
  const kinds = ExceptionKindSchema.options;
  const compared = entries.filter(
    (e) => e.person.kind === 'EMPLOYEE' && e.orders >= EXCEPTIONS_MEDIAN_MIN_ORDERS,
  );
  const medianOf = new Map<ExceptionKind, Fraction | null>();
  const medians: ExceptionMedian[] = kinds.map((kind) => {
    const rates = compared
      .map((e): Fraction => [BigInt(e.counts[kind] ?? 0), BigInt(e.orders)])
      .sort((a, b) => compare(a, b));
    let median: Fraction | null = null;
    const mid = Math.floor(rates.length / 2);
    const hi = rates[mid];
    const lo = rates.length % 2 === 0 ? rates[mid - 1] : hi;
    if (hi !== undefined && lo !== undefined)
      // The middle one, or (a/b + c/d) / 2 = (ad + cb) / 2bd for the middle two.
      median = lo === hi ? hi : [lo[0] * hi[1] + hi[0] * lo[1], 2n * lo[1] * hi[1]];
    medianOf.set(kind, median);
    return {
      kind,
      employeesCompared: compared.length,
      medianPer100Hundredths: median === null ? null : hundredths(median),
    };
  });
  const rank = { EMPLOYEE: 0, CHANNEL: 1, UNRECORDED: 2 } as const;
  const employees = [...entries]
    .sort(
      (a, b) =>
        rank[a.person.kind] - rank[b.person.kind] ||
        a.person.name.localeCompare(b.person.name) ||
        a.person.id.localeCompare(b.person.id),
    )
    .map((e) => ({
      ...e.person,
      orders: e.orders,
      kinds: kinds.map((kind) => {
        const count = e.counts[kind] ?? 0;
        const rate: Fraction | null = e.orders === 0 ? null : [BigInt(count), BigInt(e.orders)];
        const median = medianOf.get(kind) ?? null;
        const aboveUsual =
          e.person.kind === 'EMPLOYEE' &&
          rate !== null &&
          median !== null &&
          count >= EXCEPTIONS_FLAG_MIN_EVENTS &&
          // rate >= k × median, i.e. c/o >= k·m/q  <=>  c·q >= k·m·o
          rate[0] * median[1] >= BigInt(EXCEPTIONS_FLAG_MEDIAN_MULTIPLE) * median[0] * rate[1];
        return {
          kind,
          count,
          ratePer100Hundredths: rate === null ? null : hundredths(rate),
          aboveUsual,
        };
      }),
    }));
  return { employees, medians };
}

/** [events, orders]: an exact rate. */
type Fraction = [bigint, bigint];
function compare(a: Fraction, b: Fraction): number {
  const l = a[0] * b[1],
    r = b[0] * a[1];
  return l < r ? -1 : l > r ? 1 : 0;
}
/** events / orders × 100 (per 100 orders) × 100 (hundredths), rounded half up. */
function hundredths([num, den]: Fraction): number {
  const scaled = num * 10_000n;
  const q = scaled / den,
    r = scaled % den;
  return Number(2n * r >= den ? q + 1n : q);
}

/** The tender as the daily close names it; null for a test card (not money). */
function tenderName(kind: string, environment: string | null): string | null {
  if (environment === 'TEST') return null;
  if (kind === 'CASH') return 'Cash';
  if (kind === 'CARD_EXTERNAL') return 'Credit';
  if (kind === 'CUSTOMER_CREDIT') return 'Customer credit';
  return 'Card reader';
}
function recordedTenderName(tender: string): string {
  return tender === 'CASH' ? 'Cash' : 'Credit';
}

/** The undo buttons; anything else (none is expected) reads "Other". */
function undoLabel(reason: string | null): string {
  return reason !== null && Object.hasOwn(UNDO_REASON_LABELS, reason)
    ? UNDO_REASON_LABELS[reason as keyof typeof UNDO_REASON_LABELS]
    : OTHER_REASON_LABEL;
}

/**
 * The "Cancel order (manager)" buttons on the POS Orders board (apps/pos CancelAfterSale), as
 * the operations report lists them (copied, not imported). Any other text: Other.
 */
const AFTER_SALE_REASON_LABELS = [
  'Customer complaint',
  'Wrong order',
  'Never delivered',
  'Entered by mistake',
] as const;
/** Where the order was when it was cancelled (AFTER_SALE_STATUSES). */
const AFTER_SALE_FROM: Record<string, string> = {
  PICKED_UP: 'Was picked up',
  SERVED: 'Was served',
  OUT_FOR_DELIVERY: 'Was out for delivery',
  DELIVERED: 'Was delivered',
  COMPLETED: 'Was completed',
};

/** A fixed button's label as staff saw it; anything typed is "Other" (never shown). */
function fixedLabel(reason: string | null, labels: readonly string[]): string {
  const trimmed = reason?.trim() ?? '';
  return labels.find((l) => l.toLowerCase() === trimmed.toLowerCase()) ?? OTHER_REASON_LABEL;
}
