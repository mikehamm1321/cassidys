import type { Clock, IdGen } from '@cassidys/domain';
import type { OrderActor } from '@cassidys/contracts';
import { receiptTicket, validateDocument } from '@cassidys/printing';
import type { Db } from '../db';
import { OrderStore } from '../orders/store';
import { TenderStore } from '../accounting/tender';
import { PrintJobStore } from './print-jobs';
import { reprintByLine } from './reprint-by';

/** What a deliberate second receipt says on the paper and on its job row. */
export const RECEIPT_COPY_REASON = 'Customer copy';

export class ReceiptPrintError extends Error {
  constructor(
    readonly kind: 'NOT_FOUND' | 'NOT_PRINTABLE' | 'NO_PRINTER',
    message: string,
  ) {
    super(message);
  }
}

export interface ReceiptPrintInput {
  locationId: string;
  orderId: string;
  /** One press: the same key never makes a second job (the job key is built from it). */
  key: string;
  /** A deliberate extra copy: the paper carries the REPRINT banner. */
  copy: boolean;
  actor: OrderActor;
}

export interface ReceiptPrintResult {
  jobId: string;
  printerName: string;
}

/**
 * The customer receipt as a durable print job. The receipt printer is the printer this
 * terminal's cash drawer hangs on (`devices.drawer_printer_id`): the hub has no other notion
 * of "this terminal's receipt printer". The content is built here, on the hub, from the
 * order as it is now and its recorded payments (`TenderStore.forReceipt`), read in one
 * snapshot so the totals and the payments block belong to the same moment. No device I/O.
 */
export class ReceiptPrintStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async request(input: ReceiptPrintInput): Promise<ReceiptPrintResult> {
    if (!input.key.trim()) throw new Error('A receipt needs an idempotency key');
    const jobKey = `receipt/${input.orderId}/${input.key}`;
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const printer = await trx
          .selectFrom('devices as d')
          .innerJoin('printers as p', (join) =>
            join
              .onRef('p.id', '=', 'd.drawer_printer_id')
              .onRef('p.location_id', '=', 'd.location_id'),
          )
          .select(['p.id', 'p.name', 'p.enabled', 'p.columns'])
          .where('d.location_id', '=', input.locationId)
          .where('d.id', '=', input.actor.deviceId)
          .where('d.revoked_at', 'is', null)
          .executeTakeFirst();
        // The same press again: answer with the job it made, before anything is rebuilt
        // (a payment recorded in between must not turn a repeat into a conflict).
        const existing = await trx
          .selectFrom('print_jobs as j')
          .innerJoin('printers as p', 'p.id', 'j.printer_id')
          .select(['j.id', 'p.name'])
          .where('j.location_id', '=', input.locationId)
          .where('j.job_key', '=', jobKey)
          .executeTakeFirst();
        if (existing) return { jobId: existing.id, printerName: existing.name };
        if (!printer)
          throw new ReceiptPrintError(
            'NO_PRINTER',
            'No receipt printer is set up for this terminal. A manager sets it in Printers.',
          );
        if (!printer.enabled)
          throw new ReceiptPrintError(
            'NO_PRINTER',
            `The receipt printer (${printer.name}) is switched off in Printers.`,
          );
        const order = await new OrderStore(trx, this.clock, this.ids).get(input.orderId);
        if (order?.locationId !== input.locationId)
          throw new ReceiptPrintError('NOT_FOUND', 'Order not found');
        if (order.fulfillmentStatus === 'DRAFT')
          throw new ReceiptPrintError(
            'NOT_PRINTABLE',
            'This order has not been sent yet, so there is no receipt to print.',
          );
        if (order.fulfillmentStatus === 'CANCELLED')
          throw new ReceiptPrintError(
            'NOT_PRINTABLE',
            'This order was cancelled, so there is no receipt to print.',
          );
        // Q-79: an order taken for a later day has no number yet; its receipt names the day.
        if (!order.quote.ok || !order.submittedAt)
          throw new ReceiptPrintError(
            'NOT_PRINTABLE',
            'This order has no price yet, so there is no receipt to print.',
          );
        const payments = await new TenderStore(trx, this.clock, this.ids).forReceipt(
          input.locationId,
          input.orderId,
        );
        const location = await trx
          .selectFrom('locations')
          .select(['name', 'timezone'])
          .where('id', '=', input.locationId)
          .executeTakeFirstOrThrow();
        // A copy points at the latest receipt of this order, when there is one.
        const previous = input.copy
          ? await trx
              .selectFrom('print_jobs')
              .select('id')
              .where('location_id', '=', input.locationId)
              .where('job_key', 'like', `receipt/${input.orderId}/%`)
              .orderBy('created_at', 'desc')
              .orderBy('id', 'desc')
              .executeTakeFirst()
          : undefined;
        const now = this.clock.now();
        const document = receiptTicket(order, {
          columns: printer.columns,
          storeName: location.name,
          timeZone: location.timezone,
          ...(order.promise ? { promisedAt: order.promise.promisedAt } : {}),
          ...(input.copy
            ? {
                reprintReason: RECEIPT_COPY_REASON,
                reprintBy: await reprintByLine(trx, input.locationId, input.actor.employeeId, now),
              }
            : {}),
          ...(payments ? { payments } : {}),
        });
        validateDocument(document);
        const newJobId = this.ids.next();
        const jobId = await new PrintJobStore(this.db).enqueue(
          {
            id: newJobId,
            locationId: input.locationId,
            printerId: printer.id,
            key: jobKey,
            document,
            now,
            deviceId: input.actor.deviceId,
            ...(input.actor.employeeId ? { employeeId: input.actor.employeeId } : {}),
            ...(previous ? { reprintOf: previous.id, reprintReason: RECEIPT_COPY_REASON } : {}),
          },
          trx,
        );
        // A deliberate extra copy is audited with its job, in the same transaction; the
        // first receipt of an order is not, nor a press that found its job already made.
        if (input.copy && jobId === newJobId)
          await trx
            .insertInto('audit_logs')
            .values({
              id: this.ids.next(),
              location_id: input.locationId,
              occurred_at: now,
              actor_employee_id: input.actor.employeeId,
              device_id: input.actor.deviceId,
              action: 'RECEIPT_REPRINT',
              target_type: 'order',
              target_id: input.orderId,
              reason: RECEIPT_COPY_REASON,
              details: JSON.stringify({
                orderId: input.orderId,
                jobId,
                reprintOf: previous?.id ?? null,
              }),
              request_id: input.key,
            })
            .execute();
        return { jobId, printerName: printer.name };
      });
  }
}
