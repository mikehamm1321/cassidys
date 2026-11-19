import { createHash } from 'node:crypto';
import { sql, type Selectable, type Transaction } from 'kysely';
import {
  BusinessDayCloseSchema,
  BusinessDayReviewSchema,
  CloseBusinessDayRequestSchema,
  DailyCloseQuerySchema,
  DailyCloseReadinessSchema,
  type BusinessDayClose,
  type BusinessDayReview,
  type DailyClosePreview,
  type DailyCloseReadiness,
} from '@cassidys/contracts';
import { businessDate, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import { DailyCloseStore } from './daily-close';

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
      | 'BUSY',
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
        }[kind],
    );
  }
}
export interface CloseContext {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canClose: boolean;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function token(report: DailyClosePreview, readiness: DailyCloseReadiness): string {
  return digest({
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
function saved(row: Closed): BusinessDayClose {
  return BusinessDayCloseSchema.parse({
    id: row.id,
    locationId: row.location_id,
    businessDate: row.business_date,
    closedAt: row.closed_at.toISOString(),
    employeeId: row.actor_id,
    employeeName: row.employee_name,
    report: row.report,
  });
}
const ready = () =>
  DailyCloseReadinessSchema.parse({
    ready: true,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
  });
function closedView(row: Closed): BusinessDayReview {
  const { report, ...close } = saved(row),
    readiness = ready();
  return { report, close, readiness, reviewToken: token(report, readiness) };
}

export class BusinessDayStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async review(locationId: string, rawDate?: string): Promise<BusinessDayReview> {
    const query = DailyCloseQuerySchema.parse({ date: rawDate });
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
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
        if (row) return closedView(row);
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
    return BusinessDayReviewSchema.parse({
      report,
      readiness,
      reviewToken: token(report, readiness),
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
      (SELECT count(*)::text FROM orders WHERE location_id=${locationId} AND business_date<=${report.businessDate}::date
        AND fulfillment_status NOT IN ('DRAFT','CANCELLED','COMPLETED') AND (scheduled_at IS NULL OR scheduled_at<${end})) AS "openOrders",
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
    // means the drawer is short against the report unless the money really was kept. Listed
    // for the day being closed and the week before it; it does not stop the close (Q-84).
    const held = await sql<{ orderId: string; displayNumber: number | null; held: string }>`
      SELECT * FROM (SELECT o.id AS "orderId", o.display_number AS "displayNumber",
        (COALESCE((SELECT sum(p.amount_cents) FROM payments p WHERE p.order_id=o.id),0)
          - COALESCE((SELECT sum(r.amount_cents) FROM tender_refunds r WHERE r.order_id=o.id),0)
          - COALESCE((SELECT sum(c.amount_cents) FROM card_refunds c WHERE c.order_id=o.id AND c.state='SUCCEEDED'),0)
        )::text AS held, o.created_at
      FROM orders o WHERE o.location_id=${locationId} AND o.fulfillment_status='CANCELLED'
        AND o.business_date<=${report.businessDate}::date
        AND o.business_date>${report.businessDate}::date - 7
        AND EXISTS(SELECT 1 FROM payments p WHERE p.order_id=o.id)) x
      WHERE held<>'0' ORDER BY x.created_at, x."orderId"`.execute(trx);
    const cancelledWithPayments = held.rows.map((r) => ({
      orderId: r.orderId,
      displayNumber: r.displayNumber,
      heldCents: Number(r.held),
    }));
    return DailyCloseReadinessSchema.parse({
      ...values,
      // Only when there are some: a client built before this field still reads the rest.
      ...(cancelledWithPayments.length > 0 ? { cancelledWithPayments } : {}),
      ready: Object.values(values).every((n) => n === 0),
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
              return saved(prior);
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
            if (!view.readiness.ready) throw new BusinessDayError('NOT_READY');
            const result = BusinessDayCloseSchema.parse({
              id: this.ids.next(),
              locationId,
              businessDate: request.businessDate,
              closedAt: now.toISOString(),
              employeeId: context.actor.employeeId,
              employeeName: actor.name,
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
