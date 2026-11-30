import { createHash } from 'node:crypto';
import { sql, type Selectable, type Transaction } from 'kysely';
import {
  EnterSettlementRequestSchema,
  ImportSettlementRequestSchema,
  SETTLEMENT_RANGE_MAX_DAYS,
  SettlementBatchSchema,
  SettlementDateParamsSchema,
  SettlementDaySchema,
  SettlementEntrySchema,
  SettlementRangeQuerySchema,
  SettlementRangeSchema,
  type PosCredit,
  type SettlementBatch,
  type SettlementDay,
  type SettlementEntry,
  type SettlementRange,
  type SettlementSourceKind,
} from '@cassidys/contracts';
import {
  addDays,
  businessDate,
  reconcileSettlementDay,
  SETTLEMENT_SOURCES,
  SettlementImportError,
  type Clock,
  type DatedSettlementBatch,
  type IdGen,
} from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { DailyCloseStore } from './daily-close';
import { businessDates } from './dates';

type Trx = Transaction<Database>;
type Row = Selectable<Database['card_settlements']>;

export class SettlementError extends Error {
  constructor(
    readonly kind:
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'FUTURE_DAY'
      | 'STALE_REVISION'
      | 'KEY_REUSED'
      | 'IMPORT_REFUSED'
      | 'RANGE_TOO_LONG',
    message?: string,
    /** For IMPORT_REFUSED: the file line that refused the whole file. */
    readonly line?: number,
  ) {
    super(
      message ??
        {
          FORBIDDEN: 'A manager who may close the day must enter card settlements',
          NOT_FOUND: 'Location or staff not found',
          FUTURE_DAY: 'A future business day has no settlement yet',
          STALE_REVISION: 'Someone changed this day’s settlement; review it again',
          KEY_REUSED: 'This request was already used for another entry',
          IMPORT_REFUSED: 'The file was refused',
          RANGE_TOO_LONG: `List at most ${String(SETTLEMENT_RANGE_MAX_DAYS)} days at a time`,
        }[kind],
    );
  }
}

export interface SettlementContext {
  actor: { employeeId: string; deviceId: string };
  key: string;
  canEnter: boolean;
}

interface NewEntry {
  businessDate: string;
  expectedRevision: number;
  reason: string | null;
  source: SettlementSourceKind;
  fileDigest: string | null;
  batches: SettlementBatch[];
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function entryOf(row: Row): SettlementEntry {
  return SettlementEntrySchema.parse({
    id: row.id,
    businessDate: row.business_date,
    revision: row.revision,
    source: row.source,
    fileDigest: row.file_digest,
    reason: row.reason,
    enteredAt: row.entered_at.toISOString(),
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    batches: row.batches,
  });
}

/**
 * M6-T13: card settlement entries and their reconciliation with the POS's Credit records.
 * It reads tenders, refunds and the ledger through the same rows and business-day window the
 * daily close uses, and it writes only its own table and the audit log: never a payment, a
 * journal, a refund or a closed day.
 */
export class SettlementStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async day(locationId: string, rawDate: string): Promise<SettlementDay> {
    const { date } = SettlementDateParamsSchema.parse({ date: rawDate });
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const now = this.clock.now();
        if (date > (await this.today(trx, locationId, now)))
          throw new SettlementError('FUTURE_DAY');
        return this.view(trx, locationId, date, now);
      });
  }

  async range(locationId: string, raw: unknown): Promise<SettlementRange> {
    const query = SettlementRangeQuerySchema.parse(raw ?? {});
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const now = this.clock.now(),
          today = await this.today(trx, locationId, now);
        const to = query.to ?? today,
          from = query.from ?? addDays(to, -13);
        if (to > today) throw new SettlementError('FUTURE_DAY');
        if (from > to) throw new SettlementError('RANGE_TOO_LONG');
        const dates = businessDates(from, to);
        if (dates.length > SETTLEMENT_RANGE_MAX_DAYS) throw new SettlementError('RANGE_TOO_LONG');
        const days = [];
        for (const date of dates) {
          const v = await this.view(trx, locationId, date, now);
          days.push({
            businessDate: date,
            status: v.reconciliation.status,
            closed: v.closed,
            posSalesCents: v.pos.salesCents,
            batchSalesCents: v.reconciliation.batchTotals?.salesCents ?? null,
            differences: v.reconciliation.differences.length,
            revision: v.entry?.revision ?? 0,
          });
        }
        return SettlementRangeSchema.parse({ from, to, days });
      });
  }

  async enter(
    locationId: string,
    rawDate: string,
    raw: unknown,
    context: SettlementContext,
  ): Promise<SettlementDay> {
    if (!context.canEnter) throw new SettlementError('FORBIDDEN');
    const { date } = SettlementDateParamsSchema.parse({ date: rawDate });
    const request = EnterSettlementRequestSchema.parse(raw);
    return this.write(
      locationId,
      {
        businessDate: date,
        expectedRevision: request.expectedRevision,
        reason: request.reason ?? null,
        source: 'MANUAL',
        fileDigest: null,
        batches: request.batches,
      },
      context,
    );
  }

  async importFile(
    locationId: string,
    rawDate: string,
    raw: unknown,
    context: SettlementContext,
  ): Promise<SettlementDay> {
    if (!context.canEnter) throw new SettlementError('FORBIDDEN');
    const { date } = SettlementDateParamsSchema.parse({ date: rawDate });
    const request = ImportSettlementRequestSchema.parse(raw);
    let batches: SettlementBatch[];
    try {
      batches = SETTLEMENT_SOURCES[request.format].parse(request.csv, date);
    } catch (error) {
      if (error instanceof SettlementImportError)
        throw new SettlementError('IMPORT_REFUSED', error.message, error.line);
      throw error;
    }
    // The file is not stored: its batches are, and its digest says which file it was.
    const fileDigest = createHash('sha256').update(request.csv).digest('hex');
    return this.write(
      locationId,
      {
        businessDate: date,
        expectedRevision: request.expectedRevision,
        reason: request.reason ?? null,
        source: request.format,
        fileDigest,
        batches,
      },
      context,
    );
  }

  private async write(
    locationId: string,
    entry: NewEntry,
    context: SettlementContext,
  ): Promise<SettlementDay> {
    if (!context.key.trim() || context.key.length > 512) throw new SettlementError('KEY_REUSED');
    const key = `settlement:${digest(context.key)}`,
      hash = digest({ entry, actor: context.actor });
    try {
      await this.db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (trx) => {
          const actor = await trx
            .selectFrom('employees as e')
            .innerJoin('devices as d', 'd.location_id', 'e.location_id')
            .select('e.display_name as name')
            .where('e.location_id', '=', locationId)
            .where('e.id', '=', context.actor.employeeId)
            .where('e.active', '=', true)
            .where('d.id', '=', context.actor.deviceId)
            .where('d.revoked_at', 'is', null)
            .executeTakeFirst();
          if (!actor) throw new SettlementError('NOT_FOUND');
          const prior = await trx
            .selectFrom('card_settlements')
            .select(['command_hash'])
            .where('location_id', '=', locationId)
            .where('command_key', '=', key)
            .executeTakeFirst();
          if (prior) {
            if (prior.command_hash !== hash) throw new SettlementError('KEY_REUSED');
            return; // Same press again: answer the day as it is now.
          }
          const now = this.clock.now();
          if (entry.businessDate > (await this.today(trx, locationId, now)))
            throw new SettlementError('FUTURE_DAY');
          const current = await trx
            .selectFrom('card_settlements')
            .select(sql<number>`coalesce(max(revision),0)::int`.as('revision'))
            .where('location_id', '=', locationId)
            .where('business_date', '=', entry.businessDate)
            .executeTakeFirstOrThrow();
          if (current.revision !== entry.expectedRevision)
            throw new SettlementError('STALE_REVISION');
          const id = this.ids.next(),
            revision = current.revision + 1;
          await trx
            .insertInto('card_settlements')
            .values({
              id,
              location_id: locationId,
              business_date: entry.businessDate,
              revision,
              source: entry.source,
              file_digest: entry.fileDigest,
              batches: JSON.stringify(entry.batches),
              reason: entry.reason,
              employee_id: context.actor.employeeId,
              device_id: context.actor.deviceId,
              employee_name: actor.name,
              entered_at: now,
              command_key: key,
              command_hash: hash,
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
              action: revision === 1 ? 'CARD_SETTLEMENT_ENTERED' : 'CARD_SETTLEMENT_CORRECTED',
              target_type: 'card_settlement',
              target_id: id,
              reason: entry.reason,
              details: JSON.stringify({
                businessDate: entry.businessDate,
                revision,
                source: entry.source,
                fileDigest: entry.fileDigest,
                batches: entry.batches.length,
              }),
              request_id: null,
            })
            .execute();
        });
    } catch (error) {
      // Two managers saving the same revision at once: one wins, the other reviews again.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505')
        throw new SettlementError('STALE_REVISION');
      throw error;
    }
    return this.day(locationId, entry.businessDate);
  }

  private async today(trx: Trx, locationId: string, now: Date): Promise<string> {
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirst();
    if (!location) throw new SettlementError('NOT_FOUND');
    return businessDate(now, location.timezone, location.business_day_cutoff);
  }

  private async view(
    trx: Trx,
    locationId: string,
    date: string,
    now: Date,
  ): Promise<SettlementDay> {
    const { pos, online } = await this.posCredit(trx, locationId, date, now);
    const rows = await trx
      .selectFrom('card_settlements')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('business_date', '=', date)
      .orderBy('revision', 'desc')
      .execute();
    const entries = rows.map(entryOf);
    const entry = entries[0] ?? null;
    const references = [
      ...new Set(
        (entry?.batches ?? []).flatMap((b) => (b.deposit === null ? [] : [b.deposit.reference])),
      ),
    ];
    const otherDayBatches: DatedSettlementBatch[] = [];
    if (references.length > 0) {
      // The current entry of every other day that names one of these deposits.
      const others = await sql<{ business_date: string; batches: unknown }>`
        SELECT latest.business_date, latest.batches FROM (
          SELECT DISTINCT ON (business_date) business_date, batches FROM card_settlements
          WHERE location_id = ${locationId} AND business_date <> ${date}::date
          ORDER BY business_date, revision DESC) latest
        WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(latest.batches) b
          WHERE b->'deposit'->>'reference' = ANY(${references}::text[]))`.execute(trx);
      for (const row of others.rows)
        for (const batch of SettlementBatchSchema.array().parse(row.batches))
          otherDayBatches.push({ businessDate: row.business_date, batch });
    }
    const closed = await trx
      .selectFrom('business_days')
      .select('id')
      .where('location_id', '=', locationId)
      .where('business_date', '=', date)
      .executeTakeFirst();
    return SettlementDaySchema.parse({
      businessDate: date,
      closed: closed !== undefined,
      pos,
      online,
      reconciliation: reconcileSettlementDay({
        businessDate: date,
        pos,
        batches: entry?.batches ?? null,
        otherDayBatches,
      }),
      entry,
      history: entries.slice(1),
    });
  }

  /**
   * What the POS recorded as Credit on the day, with counts. The window and the business date
   * come from the daily close (journal business_date, its period end and as-of instant), and
   * the totals must equal the daily close's Credit line, or this throws rather than show a
   * second, different answer.
   *  - Sales: each recorded Credit payment +1; an undo that was not money returned (wrong
   *    button, not paid) -1; a Cash-to-Credit correction +1 and Credit-to-Cash -1.
   *  - Refunds: each undo with money returned on the terminal, and each recorded Credit refund.
   */
  private async posCredit(
    trx: Trx,
    locationId: string,
    date: string,
    now: Date,
  ): Promise<{
    pos: PosCredit;
    online: { status: 'NOT_AVAILABLE'; receivedCents: number; refundedCents: number };
  }> {
    const report = await new DailyCloseStore(this.db).previewInTransaction(
      trx,
      locationId,
      date,
      now,
    );
    const asOf = new Date(report.asOf),
      end = new Date(report.periodEnd);
    const payments = await trx
      .selectFrom('payments as p')
      .innerJoin('journal_transactions as j', 'j.id', 'p.journal_id')
      .innerJoin('money_commands as c', 'c.id', 'p.command_id')
      .select([
        'p.amount_cents as amount',
        sql<boolean>`p.reverses_payment_id IS NOT NULL`.as('reversal'),
        sql<string | null>`c.request->>'reason'`.as('reason'),
      ])
      .where('p.location_id', '=', locationId)
      .where('p.tender_type', '=', 'CARD_EXTERNAL')
      .where((eb) =>
        eb.or([
          eb('p.provider_environment', 'is', null),
          eb('p.provider_environment', '!=', 'TEST'),
        ]),
      )
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    const corrections = await trx
      .selectFrom('tender_corrections as c')
      .innerJoin('journal_transactions as j', 'j.id', 'c.journal_id')
      .select(['c.from_tender', 'c.to_tender', 'c.amount_cents'])
      .where('c.location_id', '=', locationId)
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    const refunds = await trx
      .selectFrom('tender_refunds as r')
      .innerJoin('journal_transactions as j', 'j.id', 'r.journal_id')
      .select(['r.amount_cents'])
      .where('r.location_id', '=', locationId)
      .where('r.tender', '=', 'CREDIT')
      .where('j.business_date', '=', date)
      .where('j.recorded_at', '<=', asOf)
      .where('j.recorded_at', '<', end)
      .execute();
    let salesCount = 0n,
      salesCents = 0n,
      refundsCount = 0n,
      refundsCents = 0n;
    for (const p of payments) {
      const amount = BigInt(p.amount);
      if (!p.reversal) {
        salesCount += 1n;
        salesCents += amount;
      } else if (p.reason === 'MONEY_RETURNED') {
        refundsCount += 1n;
        refundsCents -= amount; // the undo row is negative
      } else {
        salesCount -= 1n;
        salesCents += amount;
      }
    }
    for (const c of corrections) {
      const amount = BigInt(c.amount_cents);
      if (c.to_tender === 'CREDIT') {
        salesCount += 1n;
        salesCents += amount;
      } else if (c.from_tender === 'CREDIT') {
        salesCount -= 1n;
        salesCents -= amount;
      }
    }
    for (const r of refunds) {
      refundsCount += 1n;
      refundsCents += BigInt(r.amount_cents);
    }
    const credit = report.totals.tenders.credit;
    if (
      BigInt(credit.receivedCents) !== salesCents ||
      BigInt(credit.refundedCents) !== refundsCents
    )
      throw new Error('Credit totals disagree with the daily close; settlement not shown');
    return {
      pos: {
        salesCount: Number(salesCount),
        salesCents: credit.receivedCents,
        refundsCount: Number(refundsCount),
        refundsCents: credit.refundedCents,
      },
      online: {
        status: 'NOT_AVAILABLE',
        receivedCents: report.totals.tenders.online.receivedCents,
        refundedCents: report.totals.tenders.online.refundedCents,
      },
    };
  }
}
