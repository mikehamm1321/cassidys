import type { Clock, IdGen } from '@cassidys/domain';
import type { OrderActor, PrintManagerSnapshot } from '@cassidys/contracts';
import { appendText, validateDocument, type TicketDocument } from '@cassidys/printing';
import { sql } from 'kysely';
import type { Db } from '../db';
import { PrintJobStore } from './print-jobs';
import { PrintManagementError } from './errors';
export { PrintManagementError } from './errors';
interface ActionInput {
  locationId: string;
  targetId: string;
  key: string;
  reason: string;
  actor: OrderActor;
  action: 'TEST' | 'RETRY' | 'REPRINT';
}

/** No device I/O. Job state and manager audit commit together. */
export class PrintManagerStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async snapshot(locationId: string): Promise<PrintManagerSnapshot> {
    const printers = await this.db
      .selectFrom('printers')
      .select(['id', 'name', 'profile', 'transport', 'enabled'])
      .where('location_id', '=', locationId)
      .orderBy('name')
      .execute();
    const jobs = await this.db
      .selectFrom('print_jobs as j')
      .leftJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .leftJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select([
        'j.id',
        'j.printer_id',
        'j.status',
        'j.attempts',
        'j.last_error',
        'j.created_at',
        'j.reprint_of',
        's.backup_printer_id',
      ])
      .where('j.location_id', '=', locationId)
      .orderBy(
        sql`CASE j.status WHEN 'UNKNOWN' THEN 0 WHEN 'FAILED' THEN 1 WHEN 'SENDING' THEN 2 WHEN 'QUEUED' THEN 3 ELSE 4 END`,
      )
      .orderBy('j.created_at', 'desc')
      .orderBy('j.id', 'desc')
      .limit(200)
      .execute();
    return {
      printers: printers.map((p) => ({ ...p, health: 'UNOBSERVED' })),
      jobs: jobs.map((j) => ({
        id: j.id,
        printerId: j.printer_id,
        status: j.status,
        attempts: j.attempts,
        lastError: j.last_error,
        createdAt: j.created_at.toISOString(),
        reprintOf: j.reprint_of,
        backupPrinterId: j.backup_printer_id,
      })),
    };
  }

  async act(input: ActionInput): Promise<{ jobId: string }> {
    if (!input.key.trim() || !input.reason.trim())
      throw new PrintManagementError('CONFLICT', 'A key and reason are required');
    return this.db.transaction().execute(async (trx) => {
      const observed =
        input.action === 'TEST'
          ? undefined
          : await trx
              .selectFrom('print_jobs')
              .select('printer_id')
              .where('id', '=', input.targetId)
              .where('location_id', '=', input.locationId)
              .executeTakeFirst();
      if (input.action !== 'TEST' && !observed)
        throw new PrintManagementError('NOT_FOUND', 'Print job not found');
      const printerId = observed?.printer_id ?? input.targetId;
      // Match the worker's printer-before-job lock order.
      const printer = await trx
        .selectFrom('printers')
        .selectAll()
        .where('id', '=', printerId)
        .where('location_id', '=', input.locationId)
        .forUpdate()
        .executeTakeFirst();
      if (!printer) throw new PrintManagementError('NOT_FOUND', 'Printer not found');
      const job =
        input.action === 'TEST'
          ? undefined
          : await trx
              .selectFrom('print_jobs')
              .selectAll()
              .where('id', '=', input.targetId)
              .where('location_id', '=', input.locationId)
              .forUpdate()
              .executeTakeFirstOrThrow();
      const prior = await trx
        .selectFrom('audit_logs')
        .select(['reason', 'actor_employee_id', 'device_id', 'details'])
        .where('location_id', '=', input.locationId)
        .where('target_id', '=', input.targetId)
        .where('action', '=', `PRINT_${input.action}`)
        .where('request_id', '=', input.key)
        .executeTakeFirst();
      if (prior) {
        if (
          prior.reason !== input.reason ||
          prior.actor_employee_id !== input.actor.employeeId ||
          prior.device_id !== input.actor.deviceId
        )
          throw new PrintManagementError(
            'KEY_REUSED',
            'Print action key already used with different content',
          );
        return { jobId: (prior.details as { jobId: string }).jobId };
      }
      if (!printer.enabled) throw new PrintManagementError('CONFLICT', 'Printer is disabled');
      if (job && job.printer_id !== printer.id)
        throw new PrintManagementError('CONFLICT', 'Job moved; refresh its status');
      const now = this.clock.now();
      let jobId: string;
      if (input.action === 'RETRY' && job) {
        if (job.status !== 'FAILED' && job.status !== 'QUEUED')
          throw new PrintManagementError(
            'CONFLICT',
            'Only known-unsent jobs can retry; check paper before requesting a reprint',
          );
        // Invalid documents remain failed until fixed; never make them worker poison.
        validateDocument(job.document as TicketDocument);
        await trx
          .updateTable('print_jobs')
          .set({ status: 'QUEUED', available_at: now, updated_at: now, last_error: null })
          .where('id', '=', job.id)
          .execute();
        jobId = job.id;
      } else {
        const doc: TicketDocument = {
          version: 1,
          columns: printer.columns,
          lines: [],
          feedLines: 4,
          cut: 'partial',
        };
        if (input.action === 'REPRINT' && job) {
          if (job.status !== 'SENT' && job.status !== 'UNKNOWN')
            throw new PrintManagementError(
              'CONFLICT',
              'Use retry for known-unsent work; wait for sending work to finish',
            );
          const original = job.document as TicketDocument;
          validateDocument(original);
          if (original.columns !== printer.columns)
            throw new PrintManagementError(
              'CONFLICT',
              'Printer width changed; reconcile the original layout first',
            );
          appendText(doc, '** REPRINT **', { bold: true, invert: true });
          appendText(doc, `REASON: ${input.reason}`);
          doc.lines.push(...original.lines);
        } else {
          appendText(doc, 'TEST PRINT', { bold: true, invert: true });
          appendText(doc, printer.name, { bold: true });
          appendText(doc, `REQUESTED ${now.toISOString()}`);
          appendText(doc, `REASON: ${input.reason}`);
          appendText(doc, '0123456789 '.repeat(10));
        }
        validateDocument(doc);
        jobId = await new PrintJobStore(this.db).enqueue(
          {
            id: this.ids.next(),
            locationId: input.locationId,
            printerId: printer.id,
            key: `manager/${input.action}/${input.targetId}/${input.key}`,
            document: doc,
            now,
            deviceId: input.actor.deviceId,
            ...(input.actor.employeeId ? { employeeId: input.actor.employeeId } : {}),
            ...(job
              ? {
                  reprintOf: job.id,
                  reprintReason: input.reason,
                  ...(job.ticket_id ? { ticketId: job.ticket_id } : {}),
                }
              : {}),
          },
          trx,
        );
      }
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: input.locationId,
          occurred_at: now,
          actor_employee_id: input.actor.employeeId,
          device_id: input.actor.deviceId,
          action: `PRINT_${input.action}`,
          target_type: input.action === 'TEST' ? 'printer' : 'print_job',
          target_id: input.targetId,
          reason: input.reason,
          details: JSON.stringify({ jobId }),
          request_id: input.key,
        })
        .execute();
      return { jobId };
    });
  }
}
