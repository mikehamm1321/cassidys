import type { Clock, IdGen } from '@cassidys/domain';
import type { OrderActor, PrintManagerSnapshot } from '@cassidys/contracts';
import { appendText, validateDocument, type TicketDocument } from '@cassidys/printing';
import { sql } from 'kysely';
import type { Db } from '../db';
import { PrintJobStore, releaseUncertainHold } from './print-jobs';
import { PrintManagementError } from './errors';
import { PrinterHealthStore } from './health';
import { rebuildDriverSlip } from './driver-slip';
import { reprintByLine } from './reprint-by';
export { PrintManagementError } from './errors';
export * from './receipt-print';
interface ActionInput {
  locationId: string;
  targetId: string;
  key: string;
  reason: string;
  actor: OrderActor;
  action: 'TEST' | 'RETRY' | 'REPRINT' | 'CHECK';
  /** CHECK only: what the manager found on the paper. */
  outcome?: 'PRINTED' | 'NOT_NEEDED';
}

/** No device I/O. Job state and manager audit commit together. */
export class PrintManagerStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async snapshot(locationId: string): Promise<PrintManagerSnapshot> {
    const printers = await new PrinterHealthStore(this.db, this.clock, this.ids).printers(
      locationId,
    );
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
        'j.checked_at',
        'j.checked_outcome',
        's.backup_printer_id',
      ])
      .where('j.location_id', '=', locationId)
      // Jobs that still need someone first; checked ones after, so they never push an
      // unchecked job out of the 200 shown.
      .orderBy(sql`CASE WHEN j.checked_at IS NULL THEN 0 ELSE 1 END`)
      .orderBy(
        sql`CASE j.status WHEN 'UNKNOWN' THEN 0 WHEN 'FAILED' THEN 1 WHEN 'SENDING' THEN 2 WHEN 'QUEUED' THEN 3 ELSE 4 END`,
      )
      .orderBy('j.created_at', 'desc')
      .orderBy('j.id', 'desc')
      .limit(200)
      .execute();
    return {
      printers,
      jobs: jobs.map((j) => ({
        id: j.id,
        printerId: j.printer_id,
        status: j.status,
        attempts: j.attempts,
        lastError: j.last_error,
        createdAt: j.created_at.toISOString(),
        reprintOf: j.reprint_of,
        backupPrinterId: j.backup_printer_id,
        checked:
          j.checked_at === null || j.checked_outcome === null
            ? null
            : { outcome: j.checked_outcome, at: j.checked_at.toISOString() },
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
          prior.device_id !== input.actor.deviceId ||
          (prior.details as { outcome?: string }).outcome !== input.outcome
        )
          throw new PrintManagementError(
            'KEY_REUSED',
            'Print action key already used with different content',
          );
        return { jobId: (prior.details as { jobId: string }).jobId };
      }
      // A paper check sends nothing, so it works while the printer is disabled.
      if (!printer.enabled && input.action !== 'CHECK')
        throw new PrintManagementError('CONFLICT', 'Printer is disabled');
      if (job && job.printer_id !== printer.id)
        throw new PrintManagementError('CONFLICT', 'Job moved; refresh its status');
      const now = this.clock.now();
      let jobId: string;
      if (input.action === 'CHECK' && job) {
        if (input.outcome === undefined)
          throw new PrintManagementError('CONFLICT', 'Say what the paper showed');
        if (job.status !== 'FAILED' && job.status !== 'UNKNOWN')
          throw new PrintManagementError(
            'CONFLICT',
            'Only failed or uncertain jobs need a paper check',
          );
        // A failed job never reached the printer: it cannot have printed.
        if (input.outcome === 'PRINTED' && job.status !== 'UNKNOWN')
          throw new PrintManagementError(
            'CONFLICT',
            'A failed job never reached the printer; retry it, or mark it not needed',
          );
        if (job.checked_at !== null)
          throw new PrintManagementError('CONFLICT', 'This job was already checked');
        await trx
          .updateTable('print_jobs')
          .set({
            checked_at: now,
            checked_outcome: input.outcome,
            checked_by_employee_id: input.actor.employeeId,
            updated_at: now,
          })
          .where('id', '=', job.id)
          .execute();
        jobId = job.id;
      } else if (input.action === 'RETRY' && job) {
        if (job.status !== 'FAILED' && job.status !== 'QUEUED')
          throw new PrintManagementError(
            'CONFLICT',
            'Only known-unsent jobs can retry; check paper before requesting a reprint',
          );
        // Invalid documents remain failed until fixed; never make them worker poison.
        validateDocument(job.document as TicketDocument);
        await trx
          .updateTable('print_jobs')
          // A failed job marked not needed by mistake can still go out: retrying it undoes
          // the check (review finding: otherwise nothing could print that ticket again).
          .set({
            status: 'QUEUED',
            available_at: now,
            updated_at: now,
            last_error: null,
            // A3-06: a retried job gets its full retries, not one more try.
            attempts: 0,
            checked_at: null,
            checked_outcome: null,
            checked_by_employee_id: null,
          })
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
          // A driver's slip is rebuilt from the order and the hub's payments as they are now:
          // a copy of the stored one could say to collect money already paid (or undone).
          // (A copy cleared by a customer's erasure stays cleared.)
          const erased = (job.document as TicketDocument).lines[0]?.text.startsWith(
            'Ticket cleared',
          );
          const rebuilt =
            job.ticket_id && erased !== true
              ? await rebuildDriverSlip(trx, job.ticket_id, printer.columns, now, this.ids)
              : undefined;
          const original = rebuilt ?? (job.document as TicketDocument);
          validateDocument(original);
          if (original.columns !== printer.columns)
            throw new PrintManagementError(
              'CONFLICT',
              'Printer width changed; reconcile the original layout first',
            );
          // Reprinting an uncertain job is the manager's answer to it: the original is checked.
          if (job.status === 'UNKNOWN' && job.checked_at === null)
            await trx
              .updateTable('print_jobs')
              .set({
                checked_at: now,
                checked_outcome: 'REPRINTED',
                checked_by_employee_id: input.actor.employeeId,
                updated_at: now,
              })
              .where('id', '=', job.id)
              .execute();
          appendText(doc, '** REPRINT **', { bold: true, invert: true });
          appendText(doc, `REASON: ${input.reason}`);
          appendText(doc, await reprintByLine(trx, input.locationId, input.actor.employeeId, now));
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
      // A3-05a: a person has looked at this printer; end its pause after an uncertain send.
      await releaseUncertainHold(trx, printer.id, now);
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
          details: JSON.stringify({
            jobId,
            ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
          }),
          request_id: input.key,
        })
        .execute();
      return { jobId };
    });
  }
}
