import { sql, type Selectable, type Transaction } from 'kysely';
import {
  SaveTillRequestSchema,
  TillReportSchema,
  TillSchema,
  TillViewSchema,
  type Till,
  type TillReport,
  type TillView,
} from '@cassidys/contracts';
import { businessDate, type Clock, type IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { businessDates } from './dates';

type Trx = Transaction<Database>;
type Row = Selectable<Database['business_day_tills']> & { updated_by_name: string };

export class TillError extends Error {
  constructor(
    readonly kind: 'FORBIDDEN' | 'NOT_FOUND' | 'CHANGED' | 'ALREADY_CLOSED' | 'FUTURE_DAY',
  ) {
    super(
      {
        FORBIDDEN: 'A manager must record the till',
        NOT_FOUND: 'Location or staff not found',
        CHANGED: 'Someone else saved this till first; look at it again',
        ALREADY_CLOSED: 'This business day is closed; its till can no longer change',
        FUTURE_DAY: 'The till can be recorded for today or an earlier day only',
      }[kind],
    );
  }
}

export interface TillContext {
  actor: { employeeId: string; deviceId: string };
  canSave: boolean;
}

function till(row: Row): Till {
  const opening = row.opening_cents;
  const closing = row.closing_cents;
  return TillSchema.parse({
    businessDate: row.business_date,
    openingCents: opening,
    closingCents: closing,
    differenceCents: opening === null || closing === null ? null : closing - opening,
    version: row.version,
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedByName: row.updated_by_name,
  });
}

/**
 * RPT-S4: the register's opening and closing till (`contracts/src/till.ts` says what they
 * mean). The database refuses a change to a closed day's till (the migration's guard); this
 * store says why first, and saves only over the version the manager saw.
 */
export class TillStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async save(locationId: string, raw: unknown, context: TillContext): Promise<Till> {
    if (!context.canSave) throw new TillError('FORBIDDEN');
    const request = SaveTillRequestSchema.parse(raw);
    return this.db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (trx) => {
        const parents = await sql<{ name: string; timezone: string; cutoff: string }>`
          SELECT e.display_name AS name, l.timezone, l.business_day_cutoff AS cutoff
          FROM locations l
          JOIN employees e ON e.location_id = l.id AND e.id = ${context.actor.employeeId}::uuid AND e.active
          JOIN devices d ON d.location_id = l.id AND d.id = ${context.actor.deviceId}::uuid AND d.revoked_at IS NULL
          WHERE l.id = ${locationId}::uuid`.execute(trx);
        const actor = parents.rows[0];
        if (!actor) throw new TillError('NOT_FOUND');
        const now = this.clock.now();
        if (request.businessDate > businessDate(now, actor.timezone, actor.cutoff))
          throw new TillError('FUTURE_DAY');
        // The shared side of the gate, as the guard takes it: a close waits for this save, and
        // this save sees a close that committed first.
        await sql`SELECT pg_advisory_xact_lock_shared(business_day_gate(${locationId}::uuid))`.execute(
          trx,
        );
        const closed = await trx
          .selectFrom('business_days')
          .select('id')
          .where('location_id', '=', locationId)
          .where('business_date', '=', request.businessDate)
          .executeTakeFirst();
        if (closed) throw new TillError('ALREADY_CLOSED');
        const before = await trx
          .selectFrom('business_day_tills')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('business_date', '=', request.businessDate)
          .forUpdate()
          .executeTakeFirst();
        if ((before?.version ?? 0) !== request.expectedVersion) throw new TillError('CHANGED');
        const values = {
          opening_cents: request.openingCents,
          closing_cents: request.closingCents,
          version: request.expectedVersion + 1,
          updated_by_employee_id: context.actor.employeeId,
          updated_at: now,
        };
        if (before === undefined) {
          // Two first saves at once: both found no row; the second inserts nothing and is
          // told someone else saved first, not a generic conflict.
          const inserted = await trx
            .insertInto('business_day_tills')
            .values({ location_id: locationId, business_date: request.businessDate, ...values })
            .onConflict((c) => c.columns(['location_id', 'business_date']).doNothing())
            .executeTakeFirst();
          if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 0) throw new TillError('CHANGED');
        } else
          await trx
            .updateTable('business_day_tills')
            .set(values)
            .where('location_id', '=', locationId)
            .where('business_date', '=', request.businessDate)
            .execute();
        await trx
          .insertInto('audit_logs')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            occurred_at: now,
            actor_employee_id: context.actor.employeeId,
            device_id: context.actor.deviceId,
            action: 'TILL_SAVED',
            target_type: 'business_day_till',
            target_id: null,
            reason: null,
            details: JSON.stringify({
              businessDate: request.businessDate,
              before:
                before === undefined
                  ? null
                  : { openingCents: before.opening_cents, closingCents: before.closing_cents },
              after: { openingCents: request.openingCents, closingCents: request.closingCents },
            }),
            request_id: null,
          })
          .execute();
        return till({
          location_id: locationId,
          business_date: request.businessDate,
          ...values,
          updated_by_name: actor.name,
        });
      });
  }

  /** The till report: each day in the range with a till, the days without one, read only. */
  async report(
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<TillReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const saved = await rows(trx, locationId, range.from, range.to);
        const closed = new Set(
          (
            await trx
              .selectFrom('business_days')
              .select('business_date')
              .where('location_id', '=', locationId)
              .where('business_date', '>=', range.from)
              .where('business_date', '<=', range.to)
              .execute()
          ).map((r) => r.business_date),
        );
        const days = saved.map((row) => {
          const { version: _version, ...t } = till(row);
          return { ...t, closed: closed.has(row.business_date) };
        });
        const have = new Set(days.map((d) => d.businessDate));
        // A day still to come is not "missing" its till.
        const location = await trx
          .selectFrom('locations')
          .select(['timezone', 'business_day_cutoff'])
          .where('id', '=', locationId)
          .executeTakeFirstOrThrow();
        const today = businessDate(generatedAt, location.timezone, location.business_day_cutoff);
        return TillReportSchema.parse({
          from: range.from,
          to: range.to,
          generatedAt: generatedAt.toISOString(),
          days,
          missing: businessDates(range.from, range.to).filter((d) => !have.has(d) && d <= today),
          differenceCents: days.reduce((s, d) => s + (d.differenceCents ?? 0), 0),
        });
      });
  }
}

/** The day's till for the close screen, inside the review's own snapshot. */
export async function tillView(trx: Trx, locationId: string, date: string): Promise<TillView> {
  const saved = await rows(trx, locationId, date, date);
  const earlier = await trx
    .selectFrom('business_day_tills')
    .select(['business_date', 'closing_cents'])
    .where('location_id', '=', locationId)
    .where('business_date', '<', date)
    .where('closing_cents', 'is not', null)
    .orderBy('business_date', 'desc')
    .limit(1)
    .executeTakeFirst();
  return TillViewSchema.parse({
    saved: saved[0] === undefined ? null : till(saved[0]),
    suggestedOpeningCents: earlier?.closing_cents ?? null,
    suggestedFrom: earlier?.business_date ?? null,
  });
}

async function rows(trx: Trx, locationId: string, from: string, to: string): Promise<Row[]> {
  return trx
    .selectFrom('business_day_tills as t')
    .innerJoin('employees as e', (j) =>
      j.onRef('e.location_id', '=', 't.location_id').onRef('e.id', '=', 't.updated_by_employee_id'),
    )
    .selectAll('t')
    .select('e.display_name as updated_by_name')
    .where('t.location_id', '=', locationId)
    .where('t.business_date', '>=', from)
    .where('t.business_date', '<=', to)
    .orderBy('t.business_date')
    .execute();
}
