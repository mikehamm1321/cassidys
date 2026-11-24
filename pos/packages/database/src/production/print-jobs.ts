import { sql, type Selectable } from 'kysely';
import type { Db } from '../db';
import type { PrintJobsTable, PrintersTable } from '../schema';
import type { Executor } from '../outbox/queue';
import { appendText, validateDocument, type TicketDocument } from '@cassidys/printing';
import type { OrderActor } from '@cassidys/contracts';
import { PrintManagementError } from './errors';
export interface EnqueuePrintJob {
  id: string;
  locationId: string;
  printerId: string;
  key: string;
  document: unknown;
  now: Date;
  ticketId?: string;
  reprintOf?: string;
  reprintReason?: string;
  employeeId?: string;
  deviceId?: string;
}
export interface ClaimedPrintJob extends Selectable<PrintJobsTable> {
  printer: Selectable<PrintersTable>;
}
/** Claims serialize by printer. A stale SENDING lease is uncertain, never safely replayable. */
export class PrintJobStore {
  constructor(private readonly db: Db) {}
  /** Manager authorization belongs to the API (T08). Only known-unsent QUEUED work may move. */
  async rerouteToBackup(input: {
    jobId: string;
    locationId: string;
    key: string;
    reason: string;
    actor: OrderActor;
    now: Date;
    auditId: string;
  }): Promise<void> {
    if (!input.key.trim() || !input.reason.trim())
      throw new PrintManagementError('CONFLICT', 'Reroute needs an idempotency key and reason');
    await this.db.transaction().execute(async (trx) => {
      const observed = await trx
        .selectFrom('print_jobs')
        .select('printer_id')
        .where('id', '=', input.jobId)
        .where('location_id', '=', input.locationId)
        .executeTakeFirstOrThrow();
      // Same source-printer-before-job lock order as claim().
      await trx
        .selectFrom('printers')
        .select('id')
        .where('id', '=', observed.printer_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const job = await trx
        .selectFrom('print_jobs')
        .selectAll()
        .where('id', '=', input.jobId)
        .where('location_id', '=', input.locationId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('audit_logs')
        .select(['reason', 'device_id', 'actor_employee_id'])
        .where('location_id', '=', input.locationId)
        .where('action', '=', 'PRINT_REROUTED')
        .where('target_id', '=', job.id)
        .where('request_id', '=', input.key)
        .executeTakeFirst();
      if (prior) {
        if (
          prior.reason !== input.reason ||
          prior.device_id !== input.actor.deviceId ||
          prior.actor_employee_id !== input.actor.employeeId
        )
          throw new PrintManagementError('KEY_REUSED', 'Reroute idempotency conflict');
        return;
      }
      if (job.printer_id !== observed.printer_id || job.status !== 'QUEUED')
        throw new PrintManagementError(
          'CONFLICT',
          'Only queued jobs can be rerouted; reload status',
        );
      if (!job.ticket_id)
        throw new PrintManagementError('CONFLICT', 'No station backup for this job');
      const station = await trx
        .selectFrom('production_tickets')
        .innerJoin('kitchen_stations', 'kitchen_stations.id', 'production_tickets.station_id')
        .select('backup_printer_id')
        .where('production_tickets.id', '=', job.ticket_id)
        .executeTakeFirstOrThrow();
      if (!station.backup_printer_id || station.backup_printer_id === job.printer_id)
        throw new PrintManagementError('CONFLICT', 'No different configured backup');
      const backup = await trx
        .selectFrom('printers')
        .selectAll()
        .where('id', '=', station.backup_printer_id)
        .where('location_id', '=', input.locationId)
        .where('enabled', '=', true)
        .executeTakeFirst();
      if (!backup) throw new PrintManagementError('CONFLICT', 'Configured backup is unavailable');
      const original = job.document as TicketDocument;
      validateDocument(original);
      const document = reflowDocument(original, backup.columns);
      validateDocument(document);
      await trx
        .updateTable('print_jobs')
        .set({
          printer_id: backup.id,
          document: JSON.stringify(document),
          available_at: input.now,
          updated_at: input.now,
          last_error: null,
          // A3-06: the backup is a fresh start; it gets its full retries.
          attempts: 0,
        })
        .where('id', '=', job.id)
        .execute();
      // The manager chose the backup: a pause on it must not hold this ticket. The stalled
      // source keeps its pause (its other tickets would go straight into the stall).
      await releaseUncertainHold(trx, backup.id, input.now);
      await trx
        .insertInto('audit_logs')
        .values({
          id: input.auditId,
          location_id: input.locationId,
          occurred_at: input.now,
          actor_employee_id: input.actor.employeeId,
          device_id: input.actor.deviceId,
          action: 'PRINT_REROUTED',
          target_type: 'print_job',
          target_id: job.id,
          reason: input.reason,
          details: JSON.stringify({ fromPrinterId: job.printer_id, toPrinterId: backup.id }),
          request_id: input.key,
        })
        .execute();
    });
  }
  async enqueue(input: EnqueuePrintJob, executor: Executor = this.db): Promise<string> {
    const document = JSON.stringify(input.document);
    const row = await executor
      .insertInto('print_jobs')
      .values({
        id: input.id,
        location_id: input.locationId,
        printer_id: input.printerId,
        ticket_id: input.ticketId ?? null,
        job_key: input.key,
        document,
        created_at: input.now,
        updated_at: input.now,
        available_at: input.now,
        locked_by: null,
        locked_at: null,
        last_error: null,
        sent_at: null,
        reprint_of: input.reprintOf ?? null,
        reprint_reason: input.reprintReason ?? null,
        requested_by_employee_id: input.employeeId ?? null,
        requested_by_device_id: input.deviceId ?? null,
      })
      .onConflict((c) => c.columns(['location_id', 'job_key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (row) return row.id;
    const existing = await executor
      .selectFrom('print_jobs')
      .select([
        'id',
        'printer_id',
        'ticket_id',
        'reprint_of',
        'reprint_reason',
        sql<boolean>`document = ${document}::jsonb`.as('same_document'),
      ])
      .where('location_id', '=', input.locationId)
      .where('job_key', '=', input.key)
      .executeTakeFirstOrThrow();
    if (
      !existing.same_document ||
      existing.printer_id !== input.printerId ||
      existing.ticket_id !== (input.ticketId ?? null) ||
      existing.reprint_of !== (input.reprintOf ?? null) ||
      existing.reprint_reason !== (input.reprintReason ?? null)
    )
      throw new Error('Print job key already has different content');
    return existing.id;
  }
  async claim(
    locationId: string,
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedPrintJob | null> {
    if (!workerId || !Number.isSafeInteger(leaseMs) || leaseMs < 1)
      throw new Error('Invalid print lease');
    return this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('print_jobs')
        .set({
          status: 'UNKNOWN',
          last_error: 'WORKER_LEASE_EXPIRED',
          locked_by: null,
          locked_at: null,
          updated_at: now,
        })
        .where('location_id', '=', locationId)
        .where('status', '=', 'SENDING')
        .where('locked_at', '<', new Date(now.getTime() - leaseMs))
        .execute();
      // A3-05b: the printer whose waiting head ticket is oldest goes first, so no printer
      // starves behind a lower id. A3-05a: a printer is paused after an uncertain send (an
      // UNKNOWN job's available_at is that printer's pause end) unless a READY reading came
      // after it; releaseUncertainHold() ends it early.
      const candidate = await sql<{ id: string }>`
        SELECT p.id FROM printers p
        JOIN LATERAL (
          SELECT j.id, j.created_at, j.available_at FROM print_jobs j
          WHERE j.printer_id=p.id AND j.status='QUEUED'
          ORDER BY j.created_at, j.id LIMIT 1
        ) head ON true
        WHERE p.location_id=${locationId} AND p.enabled AND head.available_at<=${now}
          AND NOT EXISTS(SELECT 1 FROM print_jobs active WHERE active.printer_id=p.id AND active.status='SENDING')
          AND NOT EXISTS(SELECT 1 FROM print_jobs u
            WHERE u.location_id=${locationId} AND u.printer_id=p.id AND u.status='UNKNOWN' AND u.available_at>${now}
              AND NOT EXISTS(SELECT 1 FROM printer_health h
                WHERE h.printer_id=p.id AND h.health='READY' AND h.checked_at>u.updated_at))
        ORDER BY head.created_at, head.id FOR UPDATE OF p SKIP LOCKED LIMIT 1
      `.execute(trx);
      const id = candidate.rows[0]?.id;
      if (!id) return null;
      const printer = await trx
        .selectFrom('printers')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const job = await trx
        .selectFrom('print_jobs')
        .selectAll()
        .where('printer_id', '=', id)
        .where('status', '=', 'QUEUED')
        .orderBy('created_at')
        .orderBy('id')
        .forUpdate()
        .executeTakeFirst();
      if (!job || job.available_at > now) return null;
      const claimed = await trx
        .updateTable('print_jobs')
        .set({
          status: 'SENDING',
          locked_by: workerId,
          locked_at: now,
          attempts: job.attempts + 1,
          updated_at: now,
        })
        .where('id', '=', job.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { ...claimed, printer };
    });
  }
  /**
   * UNKNOWN ignores `availableAt`: it pauses the job's printer (A3-05a) for a time that grows
   * with each uncertain send since its last good one. SENT ends any such pause.
   */
  async settle(
    job: ClaimedPrintJob,
    status: 'SENT' | 'QUEUED' | 'FAILED' | 'UNKNOWN',
    now: Date,
    error: string | null = null,
    availableAt: Date = now,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const until =
        status === 'UNKNOWN' ? await uncertainHoldUntil(trx, job.printer_id, now) : availableAt;
      const result = await trx
        .updateTable('print_jobs')
        .set({
          status,
          last_error: error?.slice(0, 2000) ?? null,
          locked_by: null,
          locked_at: null,
          updated_at: now,
          available_at: until,
          ...(status === 'SENT' ? { sent_at: now } : {}),
        })
        .where('id', '=', job.id)
        .where('location_id', '=', job.location_id)
        .where('status', '=', 'SENDING')
        .where('locked_by', '=', job.locked_by)
        .where('attempts', '=', job.attempts)
        .executeTakeFirst();
      const settled = result.numUpdatedRows === 1n;
      if (settled && status === 'SENT') await releaseUncertainHold(trx, job.printer_id, now);
      return settled;
    });
  }
  /**
   * R-104: the printer was seen coming back (not sendable, then sendable), so the tickets
   * held behind a before-write refusal (paper out, cover open, switched off) are due now
   * instead of after the rest of their pause. One statement; it touches only QUEUED jobs of
   * this printer that a refusal put off (pushed-out `available_at`, an error recorded, not
   * locked) and changes only `available_at`. SENDING, SENT, UNKNOWN (and its printer pause)
   * and FAILED stay exactly as they are, so nothing that may have printed is sent again.
   * Returns how many jobs were made due.
   */
  async releaseRefusedHolds(locationId: string, printerId: string, now: Date): Promise<number> {
    const result = await this.db
      .updateTable('print_jobs')
      .set({ available_at: now })
      .where('location_id', '=', locationId)
      .where('printer_id', '=', printerId)
      .where('status', '=', 'QUEUED')
      .where('available_at', '>', now)
      .where('locked_by', 'is', null)
      .where('last_error', 'is not', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }
}

/** First pause after an uncertain send; doubles per further one, up to the maximum. */
export const UNKNOWN_HOLD_MS = 15_000;
export const UNKNOWN_HOLD_MAX_MS = 120_000;
/** Uncertain sends older than this no longer lengthen the pause. */
const UNKNOWN_STREAK_WINDOW_MS = 30 * 60_000;

async function uncertainHoldUntil(trx: Executor, printerId: string, now: Date): Promise<Date> {
  // Earlier uncertain sends to this printer since its last good one, not yet checked by a
  // person; an expired worker lease says nothing about the printer and is not counted.
  const row = await sql<{ n: string }>`
    SELECT count(*) AS n FROM print_jobs u
    WHERE u.printer_id=${printerId} AND u.status='UNKNOWN' AND u.checked_at IS NULL
      AND u.last_error IS DISTINCT FROM 'WORKER_LEASE_EXPIRED'
      AND u.updated_at>${new Date(now.getTime() - UNKNOWN_STREAK_WINDOW_MS)}
      AND u.updated_at>coalesce((SELECT max(s.sent_at) FROM print_jobs s
        WHERE s.printer_id=${printerId} AND s.status='SENT'), '-infinity'::timestamptz)
  `.execute(trx);
  const streak = Math.min(16, Number(row.rows[0]?.n ?? 0));
  return new Date(now.getTime() + Math.min(UNKNOWN_HOLD_MAX_MS, UNKNOWN_HOLD_MS * 2 ** streak));
}

/** Ends a printer's pause after an uncertain send (a good send, or a manager acted). */
export async function releaseUncertainHold(
  trx: Executor,
  printerId: string,
  now: Date,
): Promise<void> {
  await trx
    .updateTable('print_jobs')
    .set({ available_at: now })
    .where('printer_id', '=', printerId)
    .where('status', '=', 'UNKNOWN')
    .where('available_at', '>', now)
    .execute();
}

/**
 * A3-08: fits a stored document to another paper width. Rows that already fit stay as they
 * are; a padded row (label and right-aligned amount, or an amount alone) gives up padding
 * first; anything else wraps with its indent capped so it can never leave no room.
 */
export function reflowDocument(original: TicketDocument, columns: number): TicketDocument {
  const document: TicketDocument = { ...original, columns, lines: [] };
  for (const { text, ...style } of original.lines) {
    const width = Math.floor(columns / style.scale);
    if (text.length <= width) {
      document.lines.push({ ...style, text });
      continue;
    }
    const squeezed = squeezePadding(text, width);
    if (squeezed !== undefined) {
      document.lines.push({ ...style, text: squeezed });
      continue;
    }
    const indent = (/^ +/.exec(text)?.[0] ?? '').slice(0, Math.floor(width / 2));
    appendText(document, text, style, indent);
  }
  return document;
}

/** Shortens the widest runs of padding until the row fits; undefined if it is not padded. */
function squeezePadding(text: string, width: number): string | undefined {
  const parts = text.split(/( {2,})/);
  const leading = parts[0] === '' && parts.length > 1;
  // Padded: a gap of two or more inside the row, or an indent past the middle (right-aligned).
  const inner = parts.some((_, i) => i % 2 === 1 && !(leading && i === 1));
  if (!inner && !(leading && (parts[1]?.length ?? 0) >= width / 2)) return undefined;
  let excess = text.length - width;
  while (excess > 0) {
    let widest = -1;
    for (let i = 1; i < parts.length; i += 2) {
      const floor = leading && i === 1 ? 0 : 1;
      const room = (parts[i]?.length ?? 0) - floor;
      if (room > 0 && (widest < 0 || (parts[i]?.length ?? 0) > (parts[widest]?.length ?? 0)))
        widest = i;
    }
    if (widest < 0) return undefined;
    parts[widest] = (parts[widest] ?? '').slice(1);
    excess -= 1;
  }
  return parts.join('');
}
