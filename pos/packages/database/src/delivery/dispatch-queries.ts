import {
  DeliveryRunSchema,
  DispatchBoardSchema,
  DispatchOrderSchema,
  DispatchRunDetailSchema,
  OrderSnapshotSchema,
  type DispatchOrder,
} from '@cassidys/contracts';
import type { Clock } from '@cassidys/domain';
import type { Selectable, Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';

/**
 * Small read model: selected delivery details, never CRM notes/flags or bank values. Exported
 * so planned runs (dispatch-plans.ts) show exactly the same card as the board.
 */
export function orderCard(raw: unknown): DispatchOrder {
  const order = OrderSnapshotSchema.parse(raw);
  if (!order.quote.ok) throw new Error('Dispatch requires a confirmed quote');
  const eligibility = order.delivery?.eligibility;
  const contact = order.customer;
  const address = contact?.address;
  return DispatchOrderSchema.parse({
    id: order.id,
    revision: order.revision,
    displayNumber: order.displayNumber,
    businessDate: order.businessDate,
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    totalCents: order.quote.totalCents,
    promisedAt: order.promise?.promisedAt ?? order.fulfillment.scheduledAt ?? null,
    lineCount: order.cart.lines.length,
    note: order.fulfillment.note ?? null,
    customer: contact
      ? {
          name: contact.name,
          phone: contact.phone
            ? { number: contact.phone.number, label: contact.phone.label }
            : undefined,
          address: address
            ? {
                label: address.label,
                line1: address.line1,
                line2: address.line2,
                city: address.city,
                region: address.region,
                postalCode: address.postalCode,
                country: address.country,
                instructions: address.instructions,
              }
            : undefined,
        }
      : null,
    zone:
      eligibility?.status === 'MATCH'
        ? { id: eligibility.zoneId, name: eligibility.zoneName }
        : null,
    location: order.delivery?.location ?? null,
  });
}
async function runDetails(
  trx: Transaction<Database>,
  locationId: string,
  runs: Selectable<Database['delivery_runs']>[],
) {
  if (!runs.length) return [];
  const stops = await trx
    .selectFrom('delivery_run_stops')
    .selectAll()
    .where('location_id', '=', locationId)
    .where(
      'run_id',
      'in',
      runs.map((r) => r.id),
    )
    .orderBy('position')
    .execute();
  if (!stops.length) throw new Error('Run is missing stops');
  const rows = await trx
    .selectFrom('orders as o')
    .innerJoin('order_revisions as r', (j) =>
      j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
    )
    .select(['o.id', 'r.snapshot'])
    .where('o.location_id', '=', locationId)
    .where(
      'o.id',
      'in',
      stops.map((s) => s.order_id),
    )
    .execute();
  const orders = new Map(rows.map((r) => [r.id, orderCard(r.snapshot)]));
  return runs.map((row) => {
    const members = stops.filter((s) => s.run_id === row.id);
    const run = DeliveryRunSchema.parse({
      id: row.id,
      locationId: row.location_id,
      shiftId: row.shift_id,
      employeeId: row.employee_id,
      version: row.version,
      status: row.status,
      departedAt: row.departed_at.toISOString(),
      returnedAt: row.returned_at?.toISOString() ?? null,
      stops: members.map((s) => ({
        orderId: s.order_id,
        position: s.position,
        deliveredAt: s.delivered_at?.toISOString() ?? null,
        failure: s.failed_at
          ? { reportedAt: s.failed_at.toISOString(), reason: s.failure_reason }
          : null,
        resolution: s.resolution
          ? {
              outcome: s.resolution,
              resolvedAt: s.resolved_at?.toISOString(),
              reason: s.resolution_reason,
            }
          : null,
      })),
    });
    return DispatchRunDetailSchema.parse({
      run,
      orders: members.map((s) =>
        s.resolution
          ? { ...orderCard(s.resolved_snapshot), customer: null, note: null, location: null }
          : orders.get(s.order_id),
      ),
    });
  });
}
export class DispatchQueries {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}
  board(locationId: string) {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const rows = await trx
          .selectFrom('orders as o')
          .innerJoin('order_revisions as r', (j) =>
            j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
          )
          .select('r.snapshot')
          .where('o.location_id', '=', locationId)
          .where('o.fulfillment_type', '=', 'DELIVERY')
          .where('o.fulfillment_status', '=', 'READY')
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('delivery_run_stops as s')
                  .select('s.order_id')
                  .whereRef('s.order_id', '=', 'o.id')
                  .where('s.active', '=', true),
              ),
            ),
          )
          .orderBy('o.promised_at')
          .orderBy('o.created_at')
          .orderBy('o.id')
          .limit(101)
          .execute();
        const runs = await trx
          .selectFrom('delivery_runs')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('status', '=', 'DEPARTED')
          .orderBy('departed_at')
          .orderBy('id')
          .limit(101)
          .execute();
        return DispatchBoardSchema.parse({
          asOf: this.clock.now().toISOString(),
          readyOrders: rows.slice(0, 100).map((r) => orderCard(r.snapshot)),
          runs: await runDetails(trx, locationId, runs.slice(0, 100)),
          truncated: { orders: rows.length > 100, runs: runs.length > 100 },
        });
      });
  }
  /** Own-driver reads are limited to active runs inside the same database snapshot. */
  get(locationId: string, id: string, ownEmployeeId?: string) {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        let query = trx
          .selectFrom('delivery_runs')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('id', '=', id);
        if (ownEmployeeId)
          query = query.where('employee_id', '=', ownEmployeeId).where('status', '=', 'DEPARTED');
        const row = await query.executeTakeFirst();
        return row ? (await runDetails(trx, locationId, [row]))[0] : undefined;
      });
  }
  mine(locationId: string, employeeId: string) {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const row = await trx
          .selectFrom('delivery_runs')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('employee_id', '=', employeeId)
          .where('status', '=', 'DEPARTED')
          .executeTakeFirst();
        return row ? (await runDetails(trx, locationId, [row]))[0] : undefined;
      });
  }
}
