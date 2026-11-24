import { createHash } from 'node:crypto';
import {
  DeliveryRunSchema,
  DispatchCommandSchema,
  OrderSnapshotSchema,
  type DispatchCommand,
  type DriverNeed,
  type OrderEventBody,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { applyOrderEvents, type Clock, type IdGen } from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { LedgerStore } from '../accounting/ledger';
import { allocateDeliveredCardTips } from '../accounting/card-tips';

type Executor = Db | Transaction<Database>;
const messages = {
  SHIFT_SETTLED: 'This driver has settled cash; close the shift before starting another',
  NOT_FOUND: 'Delivery run not found',
  FORBIDDEN: 'You cannot manage this driver’s run',
  KEY_REUSED: 'Dispatch key already used with different content',
  CONFLICT: 'Run changed; reload before trying again',
  SHIFT_CHANGED: 'Driver shift changed; reload before trying again',
  DRIVER_UNAVAILABLE: 'Choose an active, available driver shift',
  DRIVER_BUSY: 'This driver is already on a run',
  ORDER_CHANGED: 'An order changed; review the group again',
  ORDER_ASSIGNED: 'An order is already assigned to a run',
  ORDER_NOT_READY: 'Choose ready delivery orders',
  STOP_DELIVERED: 'This stop is already delivered',
  STOP_FAILED: 'This stop needs manager resolution',
  STOP_RESOLVED: 'This delivery attempt has already been resolved',
  FAILURE_REQUIRED: 'Report the failed delivery before resolving it',
  UNDELIVERED_STOPS:
    'Confirm each stop’s delivery before returning; unresolved stops need manager attention',
  DRIVER_BANK_NOT_ISSUED: 'Give the driver their cash bank first (Drivers, Issue bank).',
  DRIVER_NOT_CLOCKED_IN: 'The driver is not clocked in. Clock in first.',
} as const;
export type DispatchErrorKind = keyof typeof messages;
/** Q-82: these two answer with their own code (no DISPATCH_ prefix): the screens offer the fix. */
const OWN_CODE: ReadonlySet<DispatchErrorKind> = new Set([
  'DRIVER_BANK_NOT_ISSUED',
  'DRIVER_NOT_CLOCKED_IN',
]);
export class DispatchError extends Error {
  constructor(
    readonly kind: DispatchErrorKind,
    message?: string,
  ) {
    super(message ?? messages[kind]);
  }
  /** The API error code for this refusal. */
  get apiCode(): string {
    return OWN_CODE.has(this.kind) ? this.kind : `DISPATCH_${this.kind}`;
  }
}

/** What a driver still needs before leaving on a run (Q-82, owner 2026-11-22). */
export interface DriverReadiness {
  /** In the order the refusal names them: clocking in comes first at the start of a shift. */
  needs: DriverNeed[];
}
export const bankNotIssued = (name: string) =>
  new DispatchError(
    'DRIVER_BANK_NOT_ISSUED',
    `Give ${name} their cash bank first (Drivers, ${name}, Issue bank).`,
  );
export const notClockedIn = (name: string) =>
  new DispatchError('DRIVER_NOT_CLOCKED_IN', `${name} is not clocked in. Clock in first.`);

/**
 * Q-82: a driver leaves only when clocked in (an open time entry; a driver on a break still
 * has one, so a break does not count as clocked out) and when a bank was issued for this
 * driver shift (a BANK_ISSUED cash movement; it stays for the whole shift, through a clock
 * out and back in). `lock` takes the open time entry FOR SHARE, so a CLOCK_OUT (which locks
 * it FOR UPDATE, then refuses while a run is DEPARTED) cannot cross a departure: whichever
 * commits first, the other sees it. A bank cannot be taken back, and ISSUE_BANK locks the
 * driver shift row the departure already holds.
 *
 * No manager override on purpose: each fix is one tap (Clock in, Issue bank), so there is no
 * PIN bypass to audit.
 */
export async function driverReadiness(
  db: Executor,
  locationId: string,
  shift: { id: string; employeeId: string },
  options: { lock?: boolean } = {},
): Promise<DriverReadiness> {
  let entry = db
    .selectFrom('time_entries')
    .select('id')
    .where('location_id', '=', locationId)
    .where('employee_id', '=', shift.employeeId)
    .where('clock_out_at', 'is', null);
  if (options.lock) entry = entry.forShare();
  const clockedIn = (await entry.executeTakeFirst()) !== undefined;
  const bank = await db
    .selectFrom('driver_cash_movements')
    .select('id')
    .where('location_id', '=', locationId)
    .where('shift_id', '=', shift.id)
    .where(sql<string>`payload->>'type'`, '=', 'BANK_ISSUED')
    .executeTakeFirst();
  const needs: DriverNeed[] = [];
  if (!clockedIn) needs.push('CLOCK_IN');
  if (!bank) needs.push('CASH_BANK');
  return { needs };
}

/** Throws the refusal for the first thing the driver still needs. */
export function assertReady(readiness: DriverReadiness, name: string): void {
  if (readiness.needs.includes('CLOCK_IN')) throw notClockedIn(name);
  if (readiness.needs.includes('CASH_BANK')) throw bankNotIssued(name);
}

/** Many drivers at once, for the roster and the board (display only; DEPART re-checks). */
export async function driversReadiness(
  db: Executor,
  locationId: string,
  shifts: readonly { id: string; employeeId: string }[],
  employeeIds: readonly string[] = [],
): Promise<{ clockedIn: Set<string>; banked: Set<string> }> {
  const employees = [...new Set([...employeeIds, ...shifts.map((s) => s.employeeId)])];
  const shiftIds = shifts.map((s) => s.id);
  const clocked = employees.length
    ? await db
        .selectFrom('time_entries')
        .select('employee_id')
        .where('location_id', '=', locationId)
        .where('employee_id', 'in', employees)
        .where('clock_out_at', 'is', null)
        .execute()
    : [];
  const banks = shiftIds.length
    ? await db
        .selectFrom('driver_cash_movements')
        .select('shift_id')
        .distinct()
        .where('location_id', '=', locationId)
        .where('shift_id', 'in', shiftIds)
        .where(sql<string>`payload->>'type'`, '=', 'BANK_ISSUED')
        .execute()
    : [];
  return {
    clockedIn: new Set(clocked.map((r) => r.employee_id)),
    banked: new Set(banks.map((r) => r.shift_id)),
  };
}
async function readRun(db: Executor, locationId: string, id: string) {
  const row = await db
    .selectFrom('delivery_runs')
    .selectAll()
    .where('location_id', '=', locationId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return undefined;
  const stops = await db
    .selectFrom('delivery_run_stops')
    .selectAll()
    .where('location_id', '=', locationId)
    .where('run_id', '=', id)
    .orderBy('position')
    .execute();
  return DeliveryRunSchema.parse({
    id: row.id,
    locationId: row.location_id,
    shiftId: row.shift_id,
    employeeId: row.employee_id,
    version: row.version,
    status: row.status,
    departedAt: row.departed_at.toISOString(),
    returnedAt: row.returned_at?.toISOString() ?? null,
    stops: stops.map((s) => ({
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
}
export class DispatchStore {
  private readonly orders: OrderStore;
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {
    this.orders = new OrderStore(db, clock, ids);
  }
  get(locationId: string, id: string) {
    // Both run version and stop timestamps must describe the same committed snapshot.
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute((trx) => readRun(trx, locationId, id));
  }
  async execute(
    locationId: string,
    raw: DispatchCommand,
    context: { actor: { deviceId: string; employeeId: string }; key: string; canManage: boolean },
  ) {
    const command = DispatchCommandSchema.parse(raw);
    if (['DEPART', 'RESOLVE_RETRY', 'RESOLVE_CANCEL'].includes(command.type) && !context.canManage)
      throw new DispatchError('FORBIDDEN');
    const hash = createHash('sha256')
      .update(JSON.stringify({ command, actor: context.actor }))
      .digest('hex');
    // Run membership is immutable. Read IDs first, then lock every order before location/shift.
    const initial =
      command.type === 'DEPART' ? undefined : await this.get(locationId, command.runId);
    if (command.type !== 'DEPART' && !initial) throw new DispatchError('NOT_FOUND');
    const orderIds = (
      command.type === 'DEPART'
        ? command.stops.map((s) => s.orderId)
        : (initial?.stops.map((s) => s.orderId) ?? [])
    ).sort();
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('orders')
        .select('id')
        .where('location_id', '=', locationId)
        .where('id', 'in', orderIds)
        .orderBy('id')
        .forUpdate()
        .execute();
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const current = await readRun(trx, locationId, command.runId);
      if (command.type !== 'DEPART' && !current) throw new DispatchError('NOT_FOUND');
      if (!context.canManage && current?.employeeId !== context.actor.employeeId)
        throw new DispatchError('FORBIDDEN');
      const prior = await trx
        .selectFrom('delivery_events')
        .select(['command_hash', 'run_id', 'version'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', context.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.command_hash !== hash) throw new DispatchError('KEY_REUSED');
        return { runId: prior.run_id, version: prior.version };
      }
      const now = this.clock.now();
      const loadOrder = async (id: string) => {
        const row = await trx
          .selectFrom('orders as o')
          .innerJoin('order_revisions as r', (join) =>
            join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
          )
          .select('r.snapshot')
          .where('o.id', '=', id)
          .where('o.location_id', '=', locationId)
          .executeTakeFirst();
        if (!row) throw new DispatchError('ORDER_CHANGED');
        return OrderSnapshotSchema.parse(row.snapshot);
      };
      const revise = async (order: OrderSnapshot, event: OrderEventBody) => {
        const events: OrderEventBody[] = [event];
        const state = applyOrderEvents(
          {
            channel: order.channel,
            fulfillment: order.fulfillment,
            cart: order.cart,
            fulfillmentStatus: order.fulfillmentStatus,
            paymentStatus: order.paymentStatus,
          },
          events,
        );
        return this.orders.reviseInTransaction(
          trx,
          order.id,
          order.revision,
          {
            snapshot: {
              ...order,
              fulfillmentStatus: state.fulfillmentStatus,
              revision: order.revision + 1,
              updatedAt: now.toISOString(),
            },
            events,
            actor: context.actor,
            occurredAt: now,
          },
          { dispatchRunId: command.runId },
        );
      };
      let version: number;
      if (command.type === 'DEPART') {
        if (current) throw new DispatchError('CONFLICT');
        const shift = await trx
          .selectFrom('driver_shifts')
          .selectAll()
          .where('location_id', '=', locationId)
          .where('id', '=', command.shiftId)
          .forUpdate()
          .executeTakeFirst();
        if (shift?.status !== 'OPEN' || shift.availability !== 'AVAILABLE')
          throw new DispatchError('DRIVER_UNAVAILABLE');
        if (shift.version !== command.expectedShiftVersion)
          throw new DispatchError('SHIFT_CHANGED');
        const cashState = await trx
          .selectFrom('driver_cash_states')
          .select('settled_at')
          .where('shift_id', '=', shift.id)
          .executeTakeFirst();
        if (cashState?.settled_at) throw new DispatchError('SHIFT_SETTLED');
        const employee = await trx
          .selectFrom('employees')
          .select(['active', 'role_id', 'display_name'])
          .where('location_id', '=', locationId)
          .where('id', '=', shift.employee_id)
          .forShare()
          .executeTakeFirst();
        if (!employee?.active || employee.role_id !== 'DRIVER')
          throw new DispatchError('DRIVER_UNAVAILABLE');
        const active = await trx
          .selectFrom('delivery_runs')
          .select('id')
          .where('location_id', '=', locationId)
          .where('employee_id', '=', shift.employee_id)
          .where('status', '=', 'DEPARTED')
          .executeTakeFirst();
        if (active) throw new DispatchError('DRIVER_BUSY');
        // Q-82: clocked in and given a bank. Every way a run starts comes through here.
        assertReady(
          await driverReadiness(
            trx,
            locationId,
            { id: shift.id, employeeId: shift.employee_id },
            { lock: true },
          ),
          employee.display_name,
        );
        const assigned = await trx
          .selectFrom('delivery_run_stops')
          .select('order_id')
          .where('location_id', '=', locationId)
          .where('order_id', 'in', orderIds)
          .where('active', '=', true)
          .executeTakeFirst();
        if (assigned) throw new DispatchError('ORDER_ASSIGNED');
        const group: OrderSnapshot[] = [];
        for (const stop of command.stops) {
          const order = await loadOrder(stop.orderId);
          if (order.revision !== stop.expectedRevision) throw new DispatchError('ORDER_CHANGED');
          if (
            order.fulfillmentStatus !== 'READY' ||
            order.fulfillment.type !== 'DELIVERY' ||
            !order.quote.ok
          )
            throw new DispatchError('ORDER_NOT_READY');
          group.push(order);
        }
        version = 1;
        await trx
          .insertInto('delivery_runs')
          .values({
            id: command.runId,
            location_id: locationId,
            shift_id: shift.id,
            employee_id: shift.employee_id,
            version,
            status: 'DEPARTED',
            departed_at: now,
            returned_at: null,
          })
          .execute();
        await trx
          .insertInto('delivery_run_stops')
          .values(
            group.map((order, i) => ({
              location_id: locationId,
              run_id: command.runId,
              order_id: order.id,
              position: i + 1,
              delivered_at: null,
              active: true,
            })),
          )
          .execute();
        for (const order of group) await revise(order, { type: 'OrderOutForDelivery' });
      } else {
        if (!current) throw new DispatchError('NOT_FOUND');
        if (current.status !== 'DEPARTED' || current.version !== command.expectedVersion)
          throw new DispatchError('CONFLICT');
        version = current.version + 1;
        if (command.type !== 'RETURN') {
          const stop = current.stops.find((s) => s.orderId === command.orderId);
          if (!stop) throw new DispatchError('NOT_FOUND');
          if (stop.deliveredAt) throw new DispatchError('STOP_DELIVERED');
          if (stop.resolution) throw new DispatchError('STOP_RESOLVED');
          const order = await loadOrder(command.orderId);
          if (
            order.revision !== command.expectedRevision ||
            order.fulfillmentStatus !== 'OUT_FOR_DELIVERY'
          )
            throw new DispatchError('ORDER_CHANGED');
          if (command.type === 'DELIVER') {
            if (stop.failure) throw new DispatchError('STOP_FAILED');
            await revise(order, { type: 'OrderDelivered' });
            await trx
              .updateTable('delivery_run_stops')
              .set({ delivered_at: now })
              .where('run_id', '=', command.runId)
              .where('order_id', '=', command.orderId)
              .execute();
            await allocateDeliveredCardTips(
              trx,
              new LedgerStore(this.db, this.clock, this.ids),
              locationId,
              command.orderId,
              context.actor,
              this.clock,
              this.ids,
            );
          } else if (command.type === 'REPORT_FAILURE') {
            if (stop.failure) throw new DispatchError('STOP_FAILED');
            await revise(order, {
              type: 'OrderDeliveryFailed',
              runId: command.runId,
              reason: command.reason,
            });
            await trx
              .updateTable('delivery_run_stops')
              .set({ failed_at: now, failure_reason: command.reason })
              .where('run_id', '=', command.runId)
              .where('order_id', '=', command.orderId)
              .execute();
          } else {
            if (!stop.failure) throw new DispatchError('FAILURE_REQUIRED');
            const snapshot = await revise(order, {
              type:
                command.type === 'RESOLVE_RETRY'
                  ? 'OrderDeliveryRetryAuthorized'
                  : 'OrderDeliveryCancelled',
              runId: command.runId,
              reason: command.reason,
            });
            await trx
              .updateTable('delivery_run_stops')
              .set({
                active: false,
                resolved_at: now,
                resolution: command.type === 'RESOLVE_RETRY' ? 'RETRY' : 'CANCEL',
                resolution_reason: command.reason,
                resolved_snapshot: JSON.stringify(snapshot),
              })
              .where('run_id', '=', command.runId)
              .where('order_id', '=', command.orderId)
              .execute();
          }
          await trx
            .updateTable('delivery_runs')
            .set({ version })
            .where('id', '=', command.runId)
            .execute();
        } else {
          if (current.stops.some((s) => !s.deliveredAt && !s.resolution))
            throw new DispatchError('UNDELIVERED_STOPS');
          await trx
            .updateTable('delivery_run_stops')
            .set({ active: false })
            .where('run_id', '=', command.runId)
            .execute();
          await trx
            .updateTable('delivery_runs')
            .set({ version, status: 'RETURNED', returned_at: now })
            .where('id', '=', command.runId)
            .execute();
        }
      }
      const snapshot = await readRun(trx, locationId, command.runId);
      await trx
        .insertInto('delivery_events')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          run_id: command.runId,
          version,
          command_key: context.key,
          command_hash: hash,
          event_type: command.type,
          recorded_at: now,
          device_id: context.actor.deviceId,
          employee_id: context.actor.employeeId,
          snapshot: JSON.stringify(snapshot),
        })
        .execute();
      const result = { runId: command.runId, version };
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `dispatch.${locationId}`,
        eventType: 'dispatch.changed',
        payload: result,
        availableAt: now,
      });
      return result;
    });
  }
}
