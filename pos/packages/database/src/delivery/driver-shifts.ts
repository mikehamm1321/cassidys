import { createHash } from 'node:crypto';
import {
  DriverShiftCommandSchema,
  DriverShiftSchema,
  DriverRosterSchema,
  type DriverShift,
  type DriverShiftCommand,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Selectable } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OutboxQueue } from '../outbox/queue';
import { hasUnpaidDeliveredOrders } from '../accounting/settlement';

export class DriverShiftError extends Error {
  constructor(
    readonly kind:
      | 'NOT_FOUND'
      | 'FORBIDDEN'
      | 'KEY_REUSED'
      | 'CONFLICT'
      | 'ALREADY_OPEN'
      | 'ACTIVE_RUN'
      | 'DRIVER_UNAVAILABLE'
      | 'SETTLEMENT_REQUIRED'
      | 'CLOSED',
  ) {
    super(
      {
        NOT_FOUND: 'Driver shift not found',
        FORBIDDEN: 'A manager must change another driver’s shift',
        KEY_REUSED: 'Shift command key already used with different content',
        CONFLICT: 'Driver shift changed; reload before trying again',
        ALREADY_OPEN: 'This driver already has an open shift',
        ACTIVE_RUN: 'Return the active delivery run before changing this shift',
        DRIVER_UNAVAILABLE: 'Choose an active driver at this location',
        CLOSED: 'This driver shift is closed',
        SETTLEMENT_REQUIRED: 'A manager must finish cash settlement before closing this shift',
      }[kind],
    );
  }
}
function fromRow(row: Selectable<Database['driver_shifts']>): DriverShift {
  return DriverShiftSchema.parse({
    id: row.id,
    locationId: row.location_id,
    employeeId: row.employee_id,
    version: row.version,
    status: row.status,
    availability: row.availability,
    bankCents: row.bank_cents,
    openedAt: row.opened_at.toISOString(),
    closedAt: row.closed_at?.toISOString() ?? null,
  });
}
export class DriverShiftStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}
  async get(locationId: string, id: string): Promise<DriverShift | undefined> {
    const row = await this.db
      .selectFrom('driver_shifts')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? fromRow(row) : undefined;
  }
  async roster(locationId: string) {
    const rows = await this.db
      .selectFrom('employees as e')
      .leftJoin('driver_shifts as s', (join) =>
        join
          .onRef('s.employee_id', '=', 'e.id')
          .onRef('s.location_id', '=', 'e.location_id')
          .on('s.status', '=', 'OPEN'),
      )
      .leftJoin('delivery_runs as r', (join) =>
        join
          .onRef('r.shift_id', '=', 's.id')
          .onRef('r.location_id', '=', 'e.location_id')
          .on('r.status', '=', 'DEPARTED'),
      )
      .leftJoin('driver_cash_states as c', 'c.shift_id', 's.id')
      .select([
        'e.id as employeeId',
        'e.display_name as name',
        'e.active',
        'e.role_id',
        's.id as shiftId',
        's.version',
        's.availability',
        'r.id as activeRunId',
        'c.settled_at as cashSettledAt',
      ])
      .where('e.location_id', '=', locationId)
      .where((eb) =>
        eb.or([
          eb.and([eb('e.active', '=', true), eb('e.role_id', '=', 'DRIVER')]),
          eb('s.id', 'is not', null),
        ]),
      )
      .orderBy('e.display_name')
      .orderBy('e.id')
      .limit(101)
      .execute();
    return DriverRosterSchema.parse({
      drivers: rows.slice(0, 100).map((row) => ({
        employeeId: row.employeeId,
        name: row.name,
        eligible: row.active && row.role_id === 'DRIVER' && !row.cashSettledAt,
        shift: row.shiftId
          ? {
              id: row.shiftId,
              availability: row.availability,
              version: row.version,
              activeRunId: row.activeRunId,
              cashSettled: !!row.cashSettledAt,
            }
          : null,
      })),
      truncated: rows.length > 100,
    });
  }
  async execute(
    locationId: string,
    raw: DriverShiftCommand,
    context: { actor: { deviceId: string; employeeId: string }; key: string; canManage: boolean },
  ) {
    const command = DriverShiftCommandSchema.parse(raw);
    const hash = createHash('sha256')
      .update(JSON.stringify({ command, actor: context.actor }))
      .digest('hex');
    return this.db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const row = await trx
        .selectFrom('driver_shifts')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('id', '=', command.shiftId)
        .forUpdate()
        .executeTakeFirst();
      const employeeId = command.type === 'OPEN' ? command.employeeId : row?.employee_id;
      if (!employeeId) throw new DriverShiftError('NOT_FOUND');
      if (!context.canManage && context.actor.employeeId !== employeeId)
        throw new DriverShiftError('FORBIDDEN');
      const prior = await trx
        .selectFrom('driver_shift_events')
        .select(['command_hash', 'shift_id', 'version'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', context.key)
        .executeTakeFirst();
      if (prior) {
        if (prior.command_hash !== hash) throw new DriverShiftError('KEY_REUSED');
        return { shiftId: prior.shift_id, version: prior.version };
      }
      if (command.type !== 'OPEN') {
        if (!row) throw new DriverShiftError('NOT_FOUND');
        if (row.status === 'CLOSED') throw new DriverShiftError('CLOSED');
        if (row.version !== command.expectedVersion) throw new DriverShiftError('CONFLICT');
        // A driver on the road is told to come back first; settlement can only follow that
        // (and since Q-82 every driver who leaves has a bank, so settlement is always due).
        const activeRun = await trx
          .selectFrom('delivery_runs')
          .select('id')
          .where('location_id', '=', locationId)
          .where('shift_id', '=', row.id)
          .where('status', '=', 'DEPARTED')
          .executeTakeFirst();
        if (activeRun) throw new DriverShiftError('ACTIVE_RUN');
        if (command.type === 'CLOSE') {
          const cash = await trx
            .selectFrom('driver_cash_states')
            .select('settled_at')
            .where('location_id', '=', locationId)
            .where('shift_id', '=', row.id)
            .executeTakeFirst();
          if (cash && !cash.settled_at) throw new DriverShiftError('SETTLEMENT_REQUIRED');
          if (await hasUnpaidDeliveredOrders(trx, locationId, row.id))
            throw new DriverShiftError('SETTLEMENT_REQUIRED');
        }
      }
      const employee = await trx
        .selectFrom('employees')
        .select(['active', 'role_id'])
        .where('id', '=', employeeId)
        .where('location_id', '=', locationId)
        .forShare()
        .executeTakeFirst();
      if (command.type !== 'CLOSE' && (!employee?.active || employee.role_id !== 'DRIVER'))
        throw new DriverShiftError('DRIVER_UNAVAILABLE');
      const now = this.clock.now();
      let shift: DriverShift;
      if (command.type === 'OPEN') {
        if (row) throw new DriverShiftError('CONFLICT');
        const existing = await trx
          .selectFrom('driver_shifts')
          .select('id')
          .where('location_id', '=', locationId)
          .where('employee_id', '=', employeeId)
          .where('status', '=', 'OPEN')
          .executeTakeFirst();
        if (existing) throw new DriverShiftError('ALREADY_OPEN');
        shift = fromRow(
          await trx
            .insertInto('driver_shifts')
            .values({
              id: command.shiftId,
              location_id: locationId,
              employee_id: employeeId,
              bank_cents: command.bankCents,
              status: 'OPEN',
              availability: 'AVAILABLE',
              version: 1,
              opened_at: now,
              closed_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
      } else {
        shift = fromRow(
          await trx
            .updateTable('driver_shifts')
            .set({
              version: command.expectedVersion + 1,
              ...(command.type === 'CLOSE'
                ? {
                    status: 'CLOSED' as const,
                    availability: 'UNAVAILABLE' as const,
                    closed_at: now,
                  }
                : { availability: command.availability }),
            })
            .where('id', '=', command.shiftId)
            .where('location_id', '=', locationId)
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
      }
      await trx
        .insertInto('driver_shift_events')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          shift_id: shift.id,
          version: shift.version,
          command_key: context.key,
          command_hash: hash,
          event_type: command.type,
          recorded_at: now,
          device_id: context.actor.deviceId,
          employee_id: context.actor.employeeId,
          snapshot: JSON.stringify(shift),
        })
        .execute();
      const result = { shiftId: shift.id, version: shift.version };
      await OutboxQueue.enqueue(trx, {
        id: this.ids.next(),
        locationId,
        topic: `dispatch.${locationId}`,
        eventType: 'driver-shift.changed',
        payload: result,
        availableAt: now,
      });
      return result;
    });
  }
}
