import { createHash } from 'node:crypto';
import { sql, type Selectable, type Transaction } from 'kysely';
import {
  BusinessDayCloseSchema,
  BusinessDayReviewSchema,
  CloseBusinessDayRequestSchema,
  DailyCloseQuerySchema,
  DailyCloseReadinessSchema,
  HeldMoneyKeptSchema,
  KeepHeldMoneyRequestSchema,
  type BusinessDayClose,
  type BusinessDayReview,
  type DailyCloseOtherDays,
  type DailyClosePreview,
  type DailyCloseReadiness,
  type HeldMoneyKept,
} from '@cassidys/contracts';
import { businessDate, cents, formatCents, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import { DailyCloseStore } from './daily-close';
import { tillView } from './till';

type Trx = Transaction<Database>;
type Closed = Selectable<Database['business_days']>;
export class BusinessDayError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'KEY_REUSED'
      | 'STALE_REVIEW'
      | 'NOT_READY'
      | 'ALREADY_CLOSED'
      | 'BUSY'
      | 'NOTHING_HELD',
    /** A specific reason, when the generic one would not tell the manager what to do. */
    detail?: string,
  ) {
    super(
      detail ??
        {
          FORBIDDEN: 'A manager must close the business day',
          NOT_FOUND: 'Location or staff not found',
          KEY_REUSED: 'This request was already used for another close',
          STALE_REVIEW: 'The totals or exceptions changed; review the day again',
          NOT_READY: 'Resolve the unfinished work before closing this day',
          ALREADY_CLOSED: 'This business day is already closed',
          BUSY: 'The hub is finishing another change; retry this close',
          NOTHING_HELD: 'This order is not cancelled or holds no money now; review the day again',
        }[kind],
    );
  }
}
/** The audit action that IS the Q-84 mark; read back only by this exact code, target and amount. */
const KEPT = 'HELD_MONEY_KEPT';
export interface KeepContext {
  actor: { employeeId: string; deviceId: string };
  canKeep: boolean;
}
export interface CloseContext {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canClose: boolean;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function token(
  report: DailyClosePreview,
  readiness: DailyCloseReadiness,
  otherDays?: DailyCloseOtherDays,
): string {
  return digest({
    ...(otherDays === undefined ? {} : { otherDays }),
    businessDate: report.businessDate,
    timeZone: report.timeZone,
    cutoff: report.cutoff,
    periodStart: report.periodStart,
    periodEnd: report.periodEnd,
    totals: report.totals,
    noSaleCount: report.noSaleCount,
    readiness,
  });
}
function saved(row: Closed, kept: HeldMoneyKept[]): BusinessDayClose {
  return BusinessDayCloseSchema.parse({
    id: row.id,
    locationId: row.location_id,
    businessDate: row.business_date,
    closedAt: row.closed_at.toISOString(),
    employeeId: row.actor_id,
    employeeName: row.employee_name,
    ...(kept.length > 0 ? { keptMoney: kept } : {}),
    report: row.report,
  });
}
/**
 * The kept money a close settled lives in its own BUSINESS_DAY_CLOSED audit row (written in
 * the same transaction, append-only, required by the close trigger): the saved report's
 * shape is fixed by that trigger, so it cannot carry it.
 */
async function savedKept(trx: Trx, row: Closed): Promise<HeldMoneyKept[]> {
  const audit = await trx
    .selectFrom('audit_logs')
    .select('details')
    .where('location_id', '=', row.location_id)
    .where('action', '=', 'BUSINESS_DAY_CLOSED')
    .where('target_type', '=', 'business_day')
    .where('target_id', '=', row.id)
    .executeTakeFirst();
  const kept: unknown = audit?.details['kept'];
  return kept === undefined ? [] : HeldMoneyKeptSchema.array().parse(kept);
}
function holdsMessage(displayNumber: number | null, heldCents: number): string {
  const which =
    displayNumber === null ? 'A cancelled order' : `Cancelled order #${String(displayNumber)}`;
  return `${which} still holds ${formatCents(cents(heldCents))}. If the money went back to the customer, record it: Orders, the order, Payments, Undo or Refund. If the shop kept it, mark it kept below.`;
}
/** Recorded money minus what was given back, per order: the same sum as the review's list. */
const heldSql = (order: string) =>
  sql.raw(`(COALESCE((SELECT sum(p.amount_cents) FROM payments p WHERE p.order_id=${order}),0)
    - COALESCE((SELECT sum(r.amount_cents) FROM tender_refunds r WHERE r.order_id=${order}),0)
    - COALESCE((SELECT sum(c.amount_cents) FROM card_refunds c WHERE c.order_id=${order} AND c.state='SUCCEEDED'),0))`);
const ready = () =>
  DailyCloseReadinessSchema.parse({
    ready: true,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
  });
async function closedView(
  trx: Trx,
  row: Closed,
  kept: HeldMoneyKept[],
): Promise<BusinessDayReview> {
  const { report, ...close } = saved(row, kept),
    readiness = ready();
  // Not in the saved report; worked out again from data that no longer changes (Q-79).
  const otherDays = await new DailyCloseStore(trx).otherDays(trx, row.location_id, report);
  // RPT-S4: a closed day's till can no longer change (the migration's guard).
  const till = await tillView(trx, row.location_id, row.business_date);
  return {
    report,
    close,
    readiness,
    otherDays,
    till,
    reviewToken: token(report, readiness, otherDays),
  };
}

export class BusinessDayStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async review(locationId: string, rawDate?: string): Promise<BusinessDayReview> {
    const query = DailyCloseQuerySchema.parse({ date: rawDate });
    // C4: a review only reads (the close itself runs in its own read-committed writer).
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const location = await trx
          .selectFrom('locations')
          .select(['timezone', 'business_day_cutoff'])
          .where('id', '=', locationId)
          .executeTakeFirst();
        if (!location) throw new BusinessDayError('NOT_FOUND');
        const now = this.clock.now(),
          date = query.date ?? businessDate(now, location.timezone, location.business_day_cutoff);
        const row = await trx
          .selectFrom('business_days')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('business_date', '=', date)
          .executeTakeFirst();
        if (row) return closedView(trx, row, await savedKept(trx, row));
        return this.openView(trx, locationId, date, now);
      });
  }

  private async openView(
    trx: Trx,
    locationId: string,
    date: string,
    now: Date,
  ): Promise<BusinessDayReview> {
    const report = await new DailyCloseStore(this.db).previewInTransaction(
      trx,
      locationId,
      date,
      now,
    );
    const readiness = await this.readiness(trx, locationId, report);
    const otherDays = await new DailyCloseStore(this.db).otherDays(trx, locationId, report);
    return BusinessDayReviewSchema.parse({
      report,
      readiness,
      otherDays,
      // RPT-S4: the till is typed by hand and changes nothing the review checks, so it is not
      // part of the review token (saving it never makes a review stale).
      till: await tillView(trx, locationId, date),
      reviewToken: token(report, readiness, otherDays),
      close: null,
    });
  }

  private async readiness(
    trx: Trx,
    locationId: string,
    report: DailyClosePreview,
  ): Promise<DailyCloseReadiness> {
    const end = new Date(report.periodEnd);
    const counts = await sql<{
      openOrders: string;
      pendingPayments: string;
      pendingRefunds: string;
      unsettledDrivers: string;
    }>`SELECT
      (SELECT count(*)::text FROM orders WHERE location_id=${locationId}
        AND fulfillment_status NOT IN ('DRAFT','CANCELLED','COMPLETED')
        AND ((business_date<=${report.businessDate}::date AND (scheduled_at IS NULL OR scheduled_at<${end}))
          -- Sent ahead, its time has come, but it was never numbered (its release failed).
          OR (business_date IS NULL AND scheduled_at<${end}))) AS "openOrders",
      (SELECT count(*)::text FROM payment_attempts WHERE location_id=${locationId} AND state='RESERVED' AND created_at<${end}) AS "pendingPayments",
      (SELECT count(*)::text FROM card_refunds WHERE location_id=${locationId} AND state IN ('REQUESTED','PENDING') AND created_at<${end}) AS "pendingRefunds",
      (SELECT count(*)::text FROM driver_shifts s WHERE location_id=${locationId} AND status='OPEN' AND opened_at<${end}
        AND NOT EXISTS(SELECT 1 FROM driver_cash_states cs WHERE cs.shift_id=s.id AND cs.settled_at IS NOT NULL)
        AND (EXISTS(SELECT 1 FROM money_commands c WHERE c.shift_id=s.id AND c.type IN ('ISSUE_BANK','CAPTURE_CASH','RECORD_CARD_CAPTURE','ALLOCATE_CARD_TIP','PAY_CARD_TIPS'))
          OR EXISTS(SELECT 1 FROM payments p WHERE p.shift_id=s.id))) AS "unsettledDrivers"`.execute(
      trx,
    );
    const row = counts.rows[0];
    if (!row) throw new Error('Missing readiness counts');
    const values = {
      openOrders: Number(row.openOrders),
      pendingPayments: Number(row.pendingPayments),
      pendingRefunds: Number(row.pendingRefunds),
      unsettledDrivers: Number(row.unsettledDrivers),
    };
    // A4-01: cancelling does not undo recorded money. A cancelled order still holding it
    // means the drawer is short against the report unless the shop really kept it. Listed for
    // the day being closed and the week before it. Q-84: one BLOCKS the close unless
    //  - a manager marked this exact amount kept (HELD_MONEY_KEPT; a changed amount needs a
    //    new mark), or
    //  - its day is already closed and it was cancelled before that close (that close covered
    //    it, under the old rule or kept). Cancelled after that close: blocks.
    // Its day is its business day; an order taken ahead and cancelled before its day has none
    // (Q-79), so its day is the business day it was cancelled on. Every kind of cancel counts.
    const held = await sql<{
      orderId: string;
      displayNumber: number | null;
      businessDate: string | null;
      held: string;
      dayClosed: boolean;
      keptBy: string | null;
      keptName: string | null;
      keptAt: Date | null;
      keptReason: string | null;
    }>`
      SELECT x.*, k.actor_employee_id AS "keptBy", k.display_name AS "keptName",
        k.occurred_at AS "keptAt", k.reason AS "keptReason"
      FROM (SELECT o.id AS "orderId", o.display_number AS "displayNumber",
        o.business_date::text AS "businessDate", ${heldSql('o.id')}::text AS held, o.created_at,
        EXISTS(SELECT 1 FROM business_days b WHERE b.location_id=o.location_id AND b.business_date=d.day
          AND b.closed_at>=c.at) AS "dayClosed"
      FROM orders o JOIN locations l ON l.id=o.location_id
      CROSS JOIN LATERAL (SELECT max(e.recorded_at) AS at FROM order_events e WHERE e.order_id=o.id
        AND e.type IN ('OrderCancelled','OrderCancelledAfterSale','OrderDeliveryCancelled')) c
      CROSS JOIN LATERAL (SELECT COALESCE(o.business_date,
        ((c.at AT TIME ZONE l.timezone) - l.business_day_cutoff::text::interval)::date) AS day) d
      WHERE o.location_id=${locationId} AND o.fulfillment_status='CANCELLED'
        AND d.day<=${report.businessDate}::date
        AND d.day>${report.businessDate}::date - 7
        AND EXISTS(SELECT 1 FROM payments p WHERE p.order_id=o.id)) x
      LEFT JOIN LATERAL (SELECT l.actor_employee_id, e.display_name, l.occurred_at, l.reason
        FROM audit_logs l JOIN employees e ON e.id=l.actor_employee_id AND e.location_id=l.location_id
        WHERE l.location_id=${locationId} AND l.action=${KEPT} AND l.target_type='order'
          AND l.target_id=x."orderId"::text AND l.details->>'heldCents'=x.held AND l.reason IS NOT NULL
        ORDER BY l.occurred_at, l.id LIMIT 1) k ON true
      WHERE x.held<>'0' ORDER BY x.created_at, x."orderId"`.execute(trx);
    const cancelledWithPayments = held.rows.map((r) => {
      const kept =
        r.keptBy !== null && r.keptName !== null && r.keptAt !== null && r.keptReason !== null
          ? {
              employeeId: r.keptBy,
              employeeName: r.keptName,
              keptAt: r.keptAt.toISOString(),
              reason: r.keptReason,
            }
          : undefined;
      return {
        orderId: r.orderId,
        displayNumber: r.displayNumber,
        heldCents: Number(r.held),
        ...(r.businessDate === null ? {} : { businessDate: r.businessDate }),
        blocks: !r.dayClosed && kept === undefined,
        dayClosed: r.dayClosed,
        ...(kept ? { kept } : {}),
      };
    });
    return DailyCloseReadinessSchema.parse({
      ...values,
      // Only when there are some: a client built before this field still reads the rest.
      ...(cancelledWithPayments.length > 0 ? { cancelledWithPayments } : {}),
      ready:
        Object.values(values).every((n) => n === 0) && !cancelledWithPayments.some((h) => h.blocks),
    });
  }

  /**
   * Q-84: a manager marks a cancelled order's money as kept by the shop (a deposit, a
   * no-show charge). Bound to the exact amount the manager saw; repeating it returns the first
   * mark. There is no way to take it back except recording the money returned.
   */
  async keepHeldMoney(
    locationId: string,
    orderId: string,
    raw: unknown,
    context: KeepContext,
  ): Promise<HeldMoneyKept> {
    if (!context.canKeep) throw new BusinessDayError('FORBIDDEN');
    const request = KeepHeldMoneyRequestSchema.parse(raw);
    return this.db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (trx) => {
        const actor = await trx
          .selectFrom('employees as e')
          .innerJoin('devices as d', (j) =>
            j.on('d.location_id', '=', locationId).on('d.id', '=', context.actor.deviceId),
          )
          .select('e.display_name as name')
          .where('e.id', '=', context.actor.employeeId)
          .where('e.location_id', '=', locationId)
          .where('e.active', '=', true)
          .where('d.revoked_at', 'is', null)
          .executeTakeFirst();
        if (!actor) throw new BusinessDayError('NOT_FOUND');
        // The order row lock orders this against a concurrent mark and against money writes.
        const order = await sql<{
          status: string;
          displayNumber: number | null;
          businessDate: string | null;
          held: string;
        }>`SELECT fulfillment_status AS status, display_number AS "displayNumber",
            business_date::text AS "businessDate", ${heldSql('o.id')}::text AS held
          FROM orders o WHERE o.id=${orderId}::uuid AND o.location_id=${locationId}::uuid FOR UPDATE`.execute(
          trx,
        );
        const found = order.rows[0];
        if (!found) throw new BusinessDayError('NOT_FOUND');
        const heldCents = Number(found.held);
        // No business date: taken ahead and cancelled before its day (Q-79); still keepable.
        if (found.status !== 'CANCELLED' || heldCents <= 0)
          throw new BusinessDayError('NOTHING_HELD');
        if (heldCents !== request.heldCents)
          throw new BusinessDayError(
            'STALE_REVIEW',
            `This order now holds ${formatCents(cents(heldCents))}; review the day again`,
          );
        const view = (at: Date, reason: string, employeeId: string, employeeName: string) =>
          HeldMoneyKeptSchema.parse({
            orderId,
            displayNumber: found.displayNumber,
            ...(found.businessDate === null ? {} : { businessDate: found.businessDate }),
            heldCents,
            reason,
            employeeId,
            employeeName,
            keptAt: at.toISOString(),
          });
        const prior = await trx
          .selectFrom('audit_logs as l')
          .innerJoin('employees as e', (j) =>
            j
              .onRef('e.id', '=', 'l.actor_employee_id')
              .onRef('e.location_id', '=', 'l.location_id'),
          )
          .select(['l.occurred_at', 'l.reason', 'e.id', 'e.display_name'])
          .where('l.location_id', '=', locationId)
          .where('l.action', '=', KEPT)
          .where('l.target_type', '=', 'order')
          .where('l.target_id', '=', orderId)
          .where(sql<boolean>`l.details->>'heldCents' = ${String(heldCents)}`)
          .where('l.reason', 'is not', null)
          .orderBy('l.occurred_at')
          .orderBy('l.id')
          .executeTakeFirst();
        if (prior?.reason)
          return view(prior.occurred_at, prior.reason, prior.id, prior.display_name);
        const now = this.clock.now();
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: now,
            actor_employee_id: context.actor.employeeId,
            device_id: context.actor.deviceId,
            action: 'HELD_MONEY_KEPT',
            target_type: 'order',
            target_id: orderId,
            reason: request.reason,
            details: JSON.stringify({
              heldCents,
              displayNumber: found.displayNumber,
              businessDate: found.businessDate,
            }),
            request_id: null,
          })
          .execute();
        return view(now, request.reason, context.actor.employeeId, actor.name);
      });
  }

  async close(locationId: string, raw: unknown, context: CloseContext): Promise<BusinessDayClose> {
    if (!context.canClose) throw new BusinessDayError('FORBIDDEN');
    const request = CloseBusinessDayRequestSchema.parse(raw);
    if (!context.key.trim() || context.key.length > 512) throw new BusinessDayError('KEY_REUSED');
    const key = `close-day:${digest(context.key)}`,
      hash = digest({ request, actor: context.actor });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.db
          .transaction()
          .setIsolationLevel('read committed')
          .execute(async (trx) => {
            await sql`SELECT pg_advisory_xact_lock(business_day_gate(${locationId}::uuid))`.execute(
              trx,
            );
            // Never wait on a row while excluding writer commits. These are EVERY FK parent
            // used by the close, audit and outbox inserts. Busy means roll back the entire try.
            const parents = await sql<{
              name: string;
            }>`SELECT e.display_name AS name FROM locations l
            JOIN employees e ON e.location_id=l.id AND e.id=${context.actor.employeeId}::uuid AND e.active
            JOIN devices d ON d.location_id=l.id AND d.id=${context.actor.deviceId}::uuid AND d.revoked_at IS NULL
            WHERE l.id=${locationId}::uuid FOR KEY SHARE OF l,e,d NOWAIT`.execute(trx);
            const actor = parents.rows[0];
            if (!actor) throw new BusinessDayError('NOT_FOUND');
            const prior = await trx
              .selectFrom('business_days')
              .selectAll()
              .where('location_id', '=', locationId)
              .where('command_key', '=', key)
              .executeTakeFirst();
            if (prior) {
              if (prior.command_hash !== hash) throw new BusinessDayError('KEY_REUSED');
              return saved(prior, await savedKept(trx, prior));
            }
            const closed = await trx
              .selectFrom('business_days')
              .select('id')
              .where('location_id', '=', locationId)
              .where('business_date', '=', request.businessDate)
              .executeTakeFirst();
            if (closed) throw new BusinessDayError('ALREADY_CLOSED');
            const now = this.clock.now(); // AFTER waiting: a preceding commit must be in this report.
            const view = await this.openView(trx, locationId, request.businessDate, now);
            if (view.reviewToken !== request.reviewToken)
              throw new BusinessDayError('STALE_REVIEW');
            const listed = view.readiness.cancelledWithPayments ?? [];
            if (!view.readiness.ready) {
              const first = listed.find((h) => h.blocks === true);
              const counts = [
                view.readiness.openOrders,
                view.readiness.pendingPayments,
                view.readiness.pendingRefunds,
                view.readiness.unsettledDrivers,
              ].some((n) => n > 0);
              throw new BusinessDayError(
                'NOT_READY',
                first
                  ? `${counts ? `${new BusinessDayError('NOT_READY').message}. ` : ''}${holdsMessage(first.displayNumber, first.heldCents)}`
                  : undefined,
              );
            }
            // What this close settled by "kept": not orders an earlier close already covered.
            const kept = listed.flatMap((h) =>
              h.kept && h.dayClosed !== true
                ? [
                    HeldMoneyKeptSchema.parse({
                      orderId: h.orderId,
                      displayNumber: h.displayNumber,
                      ...(h.businessDate === undefined ? {} : { businessDate: h.businessDate }),
                      heldCents: h.heldCents,
                      ...h.kept,
                    }),
                  ]
                : [],
            );
            const result = BusinessDayCloseSchema.parse({
              id: this.ids.next(),
              locationId,
              businessDate: request.businessDate,
              closedAt: now.toISOString(),
              employeeId: context.actor.employeeId,
              employeeName: actor.name,
              ...(kept.length > 0 ? { keptMoney: kept } : {}),
              report: view.report,
            });
            await trx
              .insertInto('business_days')
              .values({
                id: result.id,
                location_id: locationId,
                business_date: request.businessDate,
                closed_at: now,
                actor_id: context.actor.employeeId,
                device_id: context.actor.deviceId,
                employee_name: actor.name,
                command_key: key,
                command_hash: hash,
                report: JSON.stringify(view.report),
              })
              .execute();
            await trx
              .insertInto('audit_logs')
              .values({
                id: this.ids.next(),
                location_id: locationId,
                occurred_at: now,
                actor_employee_id: context.actor.employeeId,
                device_id: context.actor.deviceId,
                action: 'BUSINESS_DAY_CLOSED',
                target_type: 'business_day',
                target_id: result.id,
                reason: null,
                details: JSON.stringify({
                  businessDate: request.businessDate,
                  reviewToken: request.reviewToken,
                  ...(kept.length > 0 ? { kept } : {}),
                  // RPT-S4: the till as it stood when the day closed (it cannot change after).
                  ...(view.till?.saved
                    ? {
                        till: {
                          openingCents: view.till.saved.openingCents,
                          closingCents: view.till.saved.closingCents,
                        },
                      }
                    : {}),
                }),
                request_id: null,
              })
              .execute();
            await OutboxQueue.enqueue(trx, {
              id: this.ids.next(),
              locationId,
              topic: `money.${locationId}`,
              eventType: 'business-day.closed',
              payload: { closeId: result.id, businessDate: request.businessDate },
              availableAt: now,
            });
            return result;
          });
      } catch (error) {
        if (!(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '55P03'
        ))
          throw error;
        if (attempt === 2) throw new BusinessDayError('BUSY');
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
    throw new BusinessDayError('BUSY');
  }
}

/**
 * Whether the business day `at` falls on is already closed for this location: the same
 * question the database asks before any order or money write (assert_business_day_open).
 */
export async function businessDayClosed(db: Db, locationId: string, at: Date): Promise<boolean> {
  const found = await sql<{ closed: boolean }>`
    SELECT EXISTS(
      SELECT 1 FROM business_days b JOIN locations l ON l.id = b.location_id
      WHERE l.id = ${locationId}
        AND b.business_date = ((${at}::timestamptz AT TIME ZONE l.timezone) - l.business_day_cutoff::text::interval)::date
    ) AS closed
  `.execute(db);
  return found.rows[0]?.closed === true;
}
