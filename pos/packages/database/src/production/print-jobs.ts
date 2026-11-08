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
      const document: TicketDocument = { ...original, columns: backup.columns, lines: [] };
      for (const line of original.lines) {
        const indent = /^ +/.exec(line.text)?.[0] ?? '';
        appendText(document, line.text, line, indent);
      }
      validateDocument(document);
      await trx
        .updateTable('print_jobs')
        .set({
          printer_id: backup.id,
          document: JSON.stringify(document),
          available_at: input.now,
          updated_at: input.now,
          last_error: null,
        })
        .where('id', '=', job.id)
        .execute();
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
      const candidate = await sql<{ id: string }>`
        SELECT p.id FROM printers p
        WHERE p.location_id=${locationId} AND p.enabled
          AND NOT EXISTS(SELECT 1 FROM print_jobs active WHERE active.printer_id=p.id AND active.status='SENDING')
          AND EXISTS(SELECT 1 FROM print_jobs j WHERE j.printer_id=p.id AND j.status='QUEUED' AND j.available_at<=${now}
            AND NOT EXISTS(SELECT 1 FROM print_jobs older WHERE older.printer_id=p.id AND older.status='QUEUED'
              AND (older.created_at,older.id)<(j.created_at,j.id)))
        ORDER BY p.id FOR UPDATE OF p SKIP LOCKED LIMIT 1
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
  async settle(
    job: ClaimedPrintJob,
    status: 'SENT' | 'QUEUED' | 'FAILED' | 'UNKNOWN',
    now: Date,
    error: string | null = null,
    availableAt: Date = now,
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('print_jobs')
      .set({
        status,
        last_error: error?.slice(0, 2000) ?? null,
        locked_by: null,
        locked_at: null,
        updated_at: now,
        available_at: availableAt,
        ...(status === 'SENT' ? { sent_at: now } : {}),
      })
      .where('id', '=', job.id)
      .where('location_id', '=', job.location_id)
      .where('status', '=', 'SENDING')
      .where('locked_by', '=', job.locked_by)
      .where('attempts', '=', job.attempts)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }
}
