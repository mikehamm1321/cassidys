import { OrderSnapshotSchema, type OrderSnapshot } from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import {
  appendText,
  driverReceipt,
  sameDriverReceipt,
  type DriverReceiptBanner,
  type TicketDocument,
} from '@cassidys/printing';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database, KitchenStationsTable, PrintersTable } from '../schema';
import { TenderStore } from '../accounting/tender';
import { OutboxQueue } from '../outbox/queue';
import { PrintJobStore } from './print-jobs';
import { counterItems, isDriversStation, loadStationRoutes } from './shop-stations';

/**
 * The driver's receipt (owner 2026-11-14), built on the hub from the order as it is now and
 * the hub's own payment list. Customer details are personal data: built here, printed, never
 * logged.
 */

/** Before the driver leaves: a changed payment still needs a new slip. */
const NOT_LEFT = ['ACCEPTED', 'IN_PRODUCTION', 'READY'];

/** The routing transaction's own instant, for stores that take a clock. */
export const fixedClock = (now: Date): Clock => ({
  now: () => new Date(now.getTime()),
  nowMs: () => now.getTime(),
  nowIso: () => now.toISOString(),
});

/** The banner a slip for this order carries now (none: a first copy). */
export function slipBanner(
  s: Pick<OrderSnapshot, 'fulfillment' | 'fulfillmentStatus'>,
  changed: boolean,
): DriverReceiptBanner | undefined {
  if (s.fulfillmentStatus === 'CANCELLED') return 'CANCELLED';
  if (s.fulfillment.type !== 'DELIVERY') return 'NOT_DELIVERY';
  return changed ? 'CHANGED' : undefined;
}

/** The slip for the order as it is now, with the hub's current payments. */
export async function driverSlip(
  trx: Transaction<Database>,
  s: OrderSnapshot,
  options: {
    columns: number;
    timeZone: string;
    now: Date;
    ids: IdGen;
    banner?: DriverReceiptBanner | undefined;
  },
): Promise<TicketDocument> {
  const payments =
    options.banner === 'CANCELLED' || options.banner === 'NOT_DELIVERY'
      ? null
      : await new TenderStore(trx, fixedClock(options.now), options.ids).forReceipt(
          s.locationId,
          s.id,
        );
  // Q-78: the same counter list the order board shows, from the hub's own routing. Free
  // items are not in it: the receipt prints them from the quote, under the line that earned
  // each (owner 2026-11-24), or as before for a quote stored without that.
  const routes = s.quote.ok
    ? (await loadStationRoutes(trx, s.locationId, [s.menuVersionId])).routes(s.menuVersionId)
    : undefined;
  return driverReceipt(s, {
    ...(s.quote.ok && routes ? { counter: counterItems(s.quote, routes) } : {}),
    columns: options.columns,
    timeZone: options.timeZone,
    sentAt: options.now.toISOString(),
    ...(s.promise ? { promisedAt: s.promise.promisedAt } : {}),
    ...(payments ? { payments } : {}),
    ...(options.banner ? { banner: options.banner } : {}),
  });
}

/** The printer a paper station prints on: its primary, else its backup, else none. */
export function stationPrinter(
  station: Selectable<KitchenStationsTable>,
  printers: readonly Selectable<PrintersTable>[],
): Selectable<PrintersTable> | undefined {
  const primary = printers.find((p) => p.id === station.primary_printer_id);
  const backup = printers.find((p) => p.id === station.backup_printer_id);
  return primary?.enabled ? primary : backup?.enabled ? backup : (primary ?? backup);
}

/** The location's drivers station ids (normally one). */
export async function driversStationIds(
  trx: Pick<Transaction<Database>, 'selectFrom'>,
  locationId: string,
): Promise<string[]> {
  const rows = await trx
    .selectFrom('kitchen_stations')
    .select(['id', 'name'])
    .where('location_id', '=', locationId)
    .execute();
  return rows.filter(isDriversStation).map((r) => r.id);
}

/**
 * A payment recorded, undone or corrected on a delivery that already has a slip and has not
 * left: ask for a new slip after this write commits (the payment list is complete only then).
 * The scheduled-paper command does it (`refreshDriverSlip`, through `ScheduledPaperStore`).
 */
export async function requestDriverSlipRefresh(
  trx: Transaction<Database>,
  s: OrderSnapshot,
  now: Date,
  ids: IdGen,
): Promise<void> {
  if (s.fulfillment.type !== 'DELIVERY' || !NOT_LEFT.includes(s.fulfillmentStatus)) return;
  const stations = await driversStationIds(trx, s.locationId);
  if (stations.length === 0) return;
  const slip = await trx
    .selectFrom('production_tickets')
    .select('id')
    .where('order_id', '=', s.id)
    .where('station_id', 'in', stations)
    .limit(1)
    .executeTakeFirst();
  if (!slip) return;
  await OutboxQueue.enqueue(trx, {
    id: ids.next(),
    locationId: s.locationId,
    topic: `schedule.${s.locationId}`,
    eventType: 'order.paper_due',
    payload: { orderId: s.id },
    availableAt: now,
  });
}

/**
 * Print a new slip, marked CHANGED, when what the driver reads differs from the latest slip
 * (in practice: the payments). Runs on the latest locked revision; a repeat does nothing.
 */
export async function refreshDriverSlip(
  trx: Transaction<Database>,
  s: OrderSnapshot,
  now: Date,
  ids: IdGen,
): Promise<void> {
  if (
    s.fulfillment.type !== 'DELIVERY' ||
    !NOT_LEFT.includes(s.fulfillmentStatus) ||
    !s.quote.ok ||
    s.displayNumber === null
  )
    return;
  const stations = await driversStationIds(trx, s.locationId);
  if (stations.length === 0) return;
  const latest = await trx
    .selectFrom('production_tickets')
    .selectAll()
    .where('order_id', '=', s.id)
    .where('station_id', 'in', stations)
    .orderBy('order_revision', 'desc')
    .executeTakeFirst();
  if (!latest || latest.kind === 'CANCELLED' || latest.order_revision >= s.revision) return;
  const station = await trx
    .selectFrom('kitchen_stations')
    .selectAll()
    .where('id', '=', latest.station_id)
    .executeTakeFirstOrThrow();
  if (!station.enabled || station.mode === 'KDS') return;
  const printers = await trx
    .selectFrom('printers')
    .selectAll()
    .where('location_id', '=', s.locationId)
    .execute();
  const printer = stationPrinter(station, printers);
  const printed = await trx
    .selectFrom('print_jobs')
    .select('document')
    .where('ticket_id', '=', latest.id)
    .where('reprint_of', 'is', null)
    .orderBy('created_at')
    .executeTakeFirst();
  if (!printer || !printed) return;
  const location = await trx
    .selectFrom('locations')
    .select('timezone')
    .where('id', '=', s.locationId)
    .executeTakeFirstOrThrow();
  const document = await driverSlip(trx, s, {
    columns: printer.columns,
    timeZone: location.timezone,
    now,
    ids,
    banner: slipBanner(s, true),
  });
  if (sameDriverReceipt(printed.document as TicketDocument, document)) return;
  const previous = await trx
    .selectFrom('production_events')
    .select('payload')
    .where('ticket_id', '=', latest.id)
    .where('seq', '=', 1)
    .executeTakeFirstOrThrow();
  const id = ids.next();
  const key = `${s.id}/${station.id}/slip/${String(s.revision)}`;
  await trx
    .insertInto('production_tickets')
    .values({
      id,
      purpose: latest.purpose,
      location_id: s.locationId,
      order_id: s.id,
      order_revision: s.revision,
      station_id: station.id,
      kind: 'MODIFIED',
      // Paper only: nothing for the kitchen to make or bump (never counted as kitchen work).
      status: 'DONE',
      promised_at: s.promise ? new Date(s.promise.promisedAt) : null,
      fired_at: now,
      completed_at: now,
      updated_at: now,
    })
    .execute();
  await trx
    .insertInto('production_events')
    .values({
      id: ids.next(),
      location_id: s.locationId,
      ticket_id: id,
      seq: 1,
      type: 'FIRED',
      payload: JSON.stringify({
        order: (previous.payload as { order: unknown }).order,
        previousTicketId: latest.id,
      }),
      idempotency_key: key,
      device_id: 'hub-scheduler',
      employee_id: null,
      occurred_at: now,
    })
    .execute();
  await new PrintJobStore(trx).enqueue(
    {
      id: ids.next(),
      locationId: s.locationId,
      printerId: printer.id,
      ticketId: id,
      key,
      document,
      now,
      deviceId: 'hub-scheduler',
    },
    trx,
  );
}

/** What a slip that could not be built says (no customer details). */
export const SLIP_FAILED_ERROR = 'DRIVER_SLIP_FAILED';

/**
 * Run one driver's-slip step in its own savepoint. It shares the transaction of kitchen paper
 * (the send, the morning paper); if it throws (bad data the slip cannot print), only the slip
 * is undone and the kitchen paper goes on. The failure is left as a FAILED print job on the
 * drivers printer, so the printer status turns red and the print manager lists it; it says
 * only the order number. The error text is not kept or logged (it could quote order data).
 */
export async function isolatedSlip(
  trx: Transaction<Database>,
  input: {
    locationId: string;
    orderId: string;
    displayNumber: number | null;
    revision: number;
    printerId?: string | undefined;
    stationId?: string | undefined;
    now: Date;
    ids: IdGen;
    step: () => Promise<void>;
  },
): Promise<boolean> {
  await sql`SAVEPOINT driver_slip`.execute(trx);
  try {
    await input.step();
    await sql`RELEASE SAVEPOINT driver_slip`.execute(trx);
    return true;
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT driver_slip`.execute(trx);
    await sql`RELEASE SAVEPOINT driver_slip`.execute(trx);
    // A database error (a conflict, a lost connection: it has a SQLSTATE code) is the whole
    // write's problem, as before; only the slip's own failure is contained here.
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) throw error;
  }
  let { printerId, stationId } = input;
  if (printerId === undefined || stationId === undefined) {
    const stations = await trx
      .selectFrom('kitchen_stations')
      .selectAll()
      .where('location_id', '=', input.locationId)
      .orderBy('sort')
      .execute();
    const station = stations.find(isDriversStation);
    if (station) {
      const printers = await trx
        .selectFrom('printers')
        .selectAll()
        .where('location_id', '=', input.locationId)
        .execute();
      stationId = station.id;
      printerId = stationPrinter(station, printers)?.id;
    }
  }
  if (printerId === undefined || stationId === undefined) return false;
  const document: TicketDocument = {
    version: 1,
    columns: 32,
    lines: [],
    feedLines: 4,
    cut: 'partial',
  };
  appendText(
    document,
    `DRIVER RECEIPT FOR #${String(input.displayNumber ?? '?')} COULD NOT BE PRINTED. Give the driver the order from the order screen.`,
    { bold: true },
  );
  const at = input.now;
  await trx
    .insertInto('print_jobs')
    .values({
      id: input.ids.next(),
      location_id: input.locationId,
      printer_id: printerId,
      ticket_id: null,
      job_key: `${input.orderId}/${stationId}/slip-failed/${String(input.revision)}`,
      document: JSON.stringify(document),
      status: 'FAILED',
      last_error: SLIP_FAILED_ERROR,
      created_at: at,
      updated_at: at,
      available_at: at,
      locked_by: null,
      locked_at: null,
      sent_at: null,
      reprint_of: null,
      reprint_reason: null,
      requested_by_employee_id: null,
      requested_by_device_id: null,
    })
    .onConflict((c) => c.columns(['location_id', 'job_key']).doNothing())
    .execute();
  return false;
}

/** A manager's reprint of a slip: rebuilt from the order and the payments as they are now. */
export async function rebuildDriverSlip(
  trx: Transaction<Database>,
  ticketId: string,
  columns: number,
  now: Date,
  ids: IdGen,
): Promise<TicketDocument | undefined> {
  const ticket = await trx
    .selectFrom('production_tickets as t')
    .innerJoin('kitchen_stations as st', 'st.id', 't.station_id')
    .innerJoin('orders as o', 'o.id', 't.order_id')
    .innerJoin('order_revisions as r', (join) =>
      join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
    )
    .innerJoin('locations as l', 'l.id', 'o.location_id')
    .select(['st.name', 'r.snapshot', 'l.timezone'])
    .where('t.id', '=', ticketId)
    .executeTakeFirst();
  if (!ticket || !isDriversStation(ticket)) return undefined;
  const s = OrderSnapshotSchema.parse(ticket.snapshot);
  if (!s.quote.ok || s.displayNumber === null || !s.submittedAt) return undefined;
  return driverSlip(trx, s, {
    columns,
    timeZone: ticket.timezone,
    now,
    ids,
    banner: slipBanner(s, false),
  });
}

/**
 * Customer erasure: every stored driver's slip of these orders (reprints too) loses its copy.
 * One still waiting to print is called off (failed, checked as not needed, with the reason):
 * a slip on a dead printer must not keep a name and address indefinitely. One being sent now
 * keeps its status. No customer text is left.
 */
export async function eraseDriverSlips(
  trx: Db,
  locationId: string,
  orderIds: readonly string[],
  cleared: string,
): Promise<void> {
  if (orderIds.length === 0) return;
  const stations = await driversStationIds(trx, locationId);
  if (stations.length === 0) return;
  await sql`
    UPDATE print_jobs j SET document = ${cleared}::jsonb, updated_at = now(),
      status = CASE WHEN j.status = 'QUEUED' THEN 'FAILED' ELSE j.status END,
      last_error = CASE WHEN j.status = 'QUEUED' THEN 'CUSTOMER_ERASED' ELSE j.last_error END,
      checked_at = CASE WHEN j.status = 'QUEUED' THEN now() ELSE j.checked_at END,
      checked_outcome = CASE WHEN j.status = 'QUEUED' THEN 'NOT_NEEDED' ELSE j.checked_outcome END
    FROM production_tickets t
    WHERE t.location_id = j.location_id AND t.id = j.ticket_id
      AND t.order_id = ANY(${orderIds}::uuid[])
      AND t.station_id = ANY(${stations}::uuid[])
      AND (j.document IS DISTINCT FROM ${cleared}::jsonb OR j.status = 'QUEUED')`.execute(trx);
}
