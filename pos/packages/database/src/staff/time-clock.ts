import type { Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';

/** What a punch does (M9-T08b). */
export type TimePunchAction = 'CLOCK_IN' | 'CLOCK_OUT' | 'MEAL_START' | 'REST_START' | 'BREAK_END';

export interface TimeBreakRow {
  id: string;
  kind: 'MEAL' | 'REST';
  startAt: Date;
  endAt: Date | null;
}
export interface TimeEntryRow {
  id: string;
  employeeId: string;
  clockInAt: Date;
  clockOutAt: Date | null;
  revision: number;
  breaks: TimeBreakRow[];
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

/** A punch that does not fit the employee's state: the message says what to do. */
export class TimePunchError extends Error {
  override readonly name = 'TimePunchError';
  constructor(
    readonly code:
      | 'TIME_ALREADY_CLOCKED_IN'
      | 'TIME_NOT_CLOCKED_IN'
      | 'TIME_ALREADY_ON_BREAK'
      | 'TIME_NOT_ON_BREAK',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Shifts and breaks. Every punch runs in one transaction that locks the employee's open
 * shift, so two taps at once never make two shifts or two open breaks (the unique
 * indexes back this up).
 */
export class TimeClockStore {
  constructor(private readonly db: Db) {}

  /** The employee's open shift with its breaks, if clocked in. */
  async openShift(locationId: string, employeeId: string): Promise<TimeEntryRow | undefined> {
    return this.openIn(this.db, locationId, employeeId, false);
  }

  async punch(input: {
    locationId: string;
    employeeId: string;
    deviceId: string | null;
    action: TimePunchAction;
    now: Date;
    newId: () => string;
  }): Promise<TimeEntryRow> {
    const { locationId, employeeId, deviceId, action, now, newId } = input;
    return this.db.transaction().execute(async (trx) => {
      const open = await this.openIn(trx, locationId, employeeId, true);
      if (action === 'CLOCK_IN') {
        if (open !== undefined)
          throw new TimePunchError('TIME_ALREADY_CLOCKED_IN', 'Already clocked in');
        const id = newId();
        // Two clock-ins at once: neither saw an open shift to lock, so the unique index
        // stops the second; it gets the same answer as a second tap.
        await trx
          .insertInto('time_entries')
          .values({
            id,
            location_id: locationId,
            employee_id: employeeId,
            clock_in_at: now,
            clock_in_device_id: deviceId,
            created_at: now,
            updated_at: now,
          })
          .execute()
          .catch((error: unknown) => {
            if (isUniqueViolation(error))
              throw new TimePunchError('TIME_ALREADY_CLOCKED_IN', 'Already clocked in');
            throw error;
          });
        return { id, employeeId, clockInAt: now, clockOutAt: null, revision: 1, breaks: [] };
      }
      if (open === undefined)
        throw new TimePunchError('TIME_NOT_CLOCKED_IN', 'Not clocked in: clock in first');
      const onBreak = open.breaks.find((b) => b.endAt === null);
      const endBreak = async () => {
        if (onBreak === undefined) return;
        await trx
          .updateTable('time_breaks')
          .set({ end_at: now })
          .where('id', '=', onBreak.id)
          .execute();
        onBreak.endAt = now;
      };
      switch (action) {
        case 'CLOCK_OUT': {
          // Clocking out on a break ends the break at the same moment.
          await endBreak();
          await trx
            .updateTable('time_entries')
            .set((eb) => ({
              clock_out_at: now,
              clock_out_device_id: deviceId,
              updated_at: now,
              revision: eb('revision', '+', 1),
            }))
            .where('id', '=', open.id)
            .execute();
          return { ...open, clockOutAt: now, revision: open.revision + 1 };
        }
        case 'MEAL_START':
        case 'REST_START': {
          if (onBreak !== undefined)
            throw new TimePunchError('TIME_ALREADY_ON_BREAK', 'Already on a break: end it first');
          const kind = action === 'MEAL_START' ? 'MEAL' : 'REST';
          const id = newId();
          await trx
            .insertInto('time_breaks')
            .values({ id, entry_id: open.id, kind, start_at: now })
            .execute();
          return { ...open, breaks: [...open.breaks, { id, kind, startAt: now, endAt: null }] };
        }
        case 'BREAK_END': {
          if (onBreak === undefined)
            throw new TimePunchError('TIME_NOT_ON_BREAK', 'Not on a break');
          await endBreak();
          return open;
        }
      }
    });
  }

  /** Shifts that started in [from, to), with breaks, for every employee or one. */
  async shifts(
    locationId: string,
    range: { from: Date; to: Date },
    employeeId?: string,
  ): Promise<TimeEntryRow[]> {
    let query = this.db
      .selectFrom('time_entries')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('clock_in_at', '>=', range.from)
      .where('clock_in_at', '<', range.to);
    if (employeeId !== undefined) query = query.where('employee_id', '=', employeeId);
    const rows = await query.orderBy('clock_in_at').orderBy('id').execute();
    return this.withBreaks(this.db, rows);
  }

  private async openIn(
    db: Db | Transaction<Database>,
    locationId: string,
    employeeId: string,
    lock: boolean,
  ): Promise<TimeEntryRow | undefined> {
    let query = db
      .selectFrom('time_entries')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('employee_id', '=', employeeId)
      .where('clock_out_at', 'is', null);
    if (lock) query = query.forUpdate();
    const row = await query.executeTakeFirst();
    if (row === undefined) return undefined;
    return (await this.withBreaks(db, [row]))[0];
  }

  private async withBreaks(
    db: Db | Transaction<Database>,
    rows: {
      id: string;
      employee_id: string;
      clock_in_at: Date;
      clock_out_at: Date | null;
      revision: number;
    }[],
  ): Promise<TimeEntryRow[]> {
    if (rows.length === 0) return [];
    const breaks = await db
      .selectFrom('time_breaks')
      .selectAll()
      .where(
        'entry_id',
        'in',
        rows.map((r) => r.id),
      )
      .orderBy('start_at')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      clockInAt: r.clock_in_at,
      clockOutAt: r.clock_out_at,
      revision: r.revision,
      breaks: breaks
        .filter((b) => b.entry_id === r.id)
        .map((b) => ({ id: b.id, kind: b.kind, startAt: b.start_at, endAt: b.end_at })),
    }));
  }
}
