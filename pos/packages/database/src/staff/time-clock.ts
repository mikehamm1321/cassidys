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

/** A shift as a manager sets it (M9-T08c). */
export interface ShiftTimes {
  clockInAt: Date;
  clockOutAt: Date | null;
  breaks: readonly { kind: 'MEAL' | 'REST'; startAt: Date; endAt: Date | null }[];
}

/** A manager's fix that cannot be saved: the message says what to do. */
export class TimeShiftError extends Error {
  override readonly name = 'TimeShiftError';
  constructor(
    readonly code:
      | 'TIME_SHIFT_NOT_FOUND'
      | 'TIME_SHIFT_CHANGED'
      | 'TIME_SHIFT_OVERLAP'
      | 'TIME_SHIFT_TWO_OPEN'
      | 'TIME_SHIFT_IN_FUTURE',
    message: string,
  ) {
    super(message);
  }
}

/** A fix that would leave two open shifts, or two open breaks, hits the unique indexes. */
function reopened(error: unknown): never {
  if (isUniqueViolation(error))
    throw new TimeShiftError(
      'TIME_SHIFT_TWO_OPEN',
      'Only one shift (and one break in it) can be left open: give it an end time',
    );
  throw error;
}

/**
 * A manager records what happened, never what will: a time later than now would be paid
 * again when the person punches in for real.
 */
function assertNotLater(next: ShiftTimes, now: Date): void {
  const times = [
    next.clockInAt,
    next.clockOutAt,
    ...next.breaks.flatMap((b) => [b.startAt, b.endAt]),
  ];
  if (times.some((t) => t !== null && t > now))
    throw new TimeShiftError(
      'TIME_SHIFT_IN_FUTURE',
      'Times cannot be later than now. If they are still working, leave the clock-out empty.',
    );
}

/** A punch that does not fit the employee's state: the message says what to do. */
export class TimePunchError extends Error {
  override readonly name = 'TimePunchError';
  constructor(
    readonly code:
      | 'TIME_ALREADY_CLOCKED_IN'
      | 'TIME_NOT_CLOCKED_IN'
      | 'TIME_ALREADY_ON_BREAK'
      | 'TIME_NOT_ON_BREAK'
      | 'TIME_SHIFT_OVERLAP'
      | 'TIME_CLOCK_BEHIND'
      | 'ACTIVE_RUN',
    message: string,
    /** For TIME_SHIFT_OVERLAP: the recorded shift a clock-in would overlap. */
    readonly overlap?: { clockInAt: Date; clockOutAt: Date },
  ) {
    super(message);
  }
}

function isCheckViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23514';
}

/** The later of the instants. */
function latest(first: Date, ...rest: (Date | null)[]): Date {
  let at = first;
  for (const d of rest) if (d !== null && d > at) at = d;
  return at;
}

/**
 * Shifts and breaks. Every punch runs in one transaction that locks the employee's open
 * shift, so two taps at once never make two shifts or two open breaks (the unique
 * indexes back this up). A clock-in, an added shift and a fix also lock the employee's
 * row first, so their overlap checks never race.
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
    const { locationId, employeeId, action } = input;
    return this.db
      .transaction()
      .execute(async (trx) => {
        // A clock-in takes the employee's row first (as a manager's add or fix does), so its
        // overlap check cannot race theirs.
        if (action === 'CLOCK_IN') await this.lockEmployee(trx, locationId, employeeId);
        const open = await this.openIn(trx, locationId, employeeId, true);
        if (action === 'CLOCK_IN') {
          if (open !== undefined)
            throw new TimePunchError('TIME_ALREADY_CLOCKED_IN', 'Already clocked in');
          return await this.clockIn(trx, input);
        }
        if (open === undefined)
          throw new TimePunchError('TIME_NOT_CLOCKED_IN', 'Not clocked in: clock in first');
        return await this.punchOpen(trx, input, open);
      })
      .catch((error: unknown) => {
        // Clamping keeps every end after its start; should a check still fail, the employee
        // gets a clear answer, not a server error.
        if (isCheckViolation(error))
          throw new TimePunchError(
            'TIME_CLOCK_BEHIND',
            'The time on the hub is behind this shift. Ask a manager to fix the shift.',
          );
        throw error;
      });
  }

  /** A new shift from now, unless it would overlap one already recorded. */
  private async clockIn(
    trx: Transaction<Database>,
    input: {
      locationId: string;
      employeeId: string;
      deviceId: string | null;
      now: Date;
      newId: () => string;
    },
  ): Promise<TimeEntryRow> {
    const { locationId, employeeId, deviceId, now, newId } = input;
    // A closed shift still running at this moment (a manager's entry, or a clock that was
    // ahead): name it so a manager can fix it, rather than paying the hours twice.
    const over = await trx
      .selectFrom('time_entries')
      .select(['clock_in_at', 'clock_out_at'])
      .where('location_id', '=', locationId)
      .where('employee_id', '=', employeeId)
      .where('clock_out_at', '>', now)
      .orderBy('clock_in_at')
      .executeTakeFirst();
    if (over?.clock_out_at)
      throw new TimePunchError(
        'TIME_SHIFT_OVERLAP',
        `A shift from ${over.clock_in_at.toISOString()} to ${over.clock_out_at.toISOString()} is already recorded for this time. Ask a manager to fix that shift, then clock in.`,
        { clockInAt: over.clock_in_at, clockOutAt: over.clock_out_at },
      );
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

  /** A punch on the open shift: clock out, start or end a break. */
  private async punchOpen(
    trx: Transaction<Database>,
    input: {
      locationId: string;
      employeeId: string;
      deviceId: string | null;
      action: TimePunchAction;
      now: Date;
      newId: () => string;
    },
    open: TimeEntryRow,
  ): Promise<TimeEntryRow> {
    const { locationId, employeeId, deviceId, action, now, newId } = input;
    const onBreak = open.breaks.find((b) => b.endAt === null);
    // If the hub clock stepped back before the shift (or the break), an end before its
    // start is never written: it is held at the start and noted for a manager.
    const noteClamped = async (recordedAt: Date) => {
      if (recordedAt.getTime() === now.getTime()) return;
      await trx
        .insertInto('audit_logs')
        .values({
          id: newId(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: employeeId,
          device_id: deviceId,
          action: 'TIME_PUNCH_CLAMPED',
          target_type: 'time_entry',
          target_id: open.id,
          reason: 'The hub clock was behind this shift',
          details: JSON.stringify({
            action,
            entryId: open.id,
            clockAt: now.toISOString(),
            recordedAt: recordedAt.toISOString(),
          }),
          request_id: null,
        })
        .execute();
    };
    const endBreak = async (): Promise<Date | null> => {
      if (onBreak === undefined) return null;
      const end = latest(now, onBreak.startAt);
      await trx
        .updateTable('time_breaks')
        .set({ end_at: end })
        .where('id', '=', onBreak.id)
        .execute();
      onBreak.endAt = end;
      return end;
    };
    // Every punch moves the shift's revision, so a manager's fix made from an older view
    // (before this break) is refused rather than silently dropping the break.
    const bump = async () => {
      await trx
        .updateTable('time_entries')
        .set((eb) => ({ updated_at: now, revision: eb('revision', '+', 1) }))
        .where('id', '=', open.id)
        .execute();
      open.revision += 1;
    };
    switch (action) {
      case 'CLOCK_OUT': {
        // Out on the road (and maybe holding cash): the rest of the drive is work time.
        const run = await trx
          .selectFrom('delivery_runs')
          .select('id')
          .where('location_id', '=', locationId)
          .where('employee_id', '=', employeeId)
          .where('status', '=', 'DEPARTED')
          .executeTakeFirst();
        if (run !== undefined)
          throw new TimePunchError(
            'ACTIVE_RUN',
            'You are still out on a delivery run. Clock out when you are back.',
          );
        // Clocking out on a break ends the break at the same moment.
        await endBreak();
        const out = latest(
          now,
          open.clockInAt,
          ...open.breaks.flatMap((b) => [b.startAt, b.endAt]),
        );
        await trx
          .updateTable('time_entries')
          .set((eb) => ({
            clock_out_at: out,
            clock_out_device_id: deviceId,
            updated_at: now,
            revision: eb('revision', '+', 1),
          }))
          .where('id', '=', open.id)
          .execute();
        await noteClamped(out);
        return { ...open, clockOutAt: out, revision: open.revision + 1 };
      }
      case 'MEAL_START':
      case 'REST_START': {
        if (onBreak !== undefined)
          throw new TimePunchError('TIME_ALREADY_ON_BREAK', 'Already on a break: end it first');
        const kind = action === 'MEAL_START' ? 'MEAL' : 'REST';
        const id = newId();
        // Never before the clock-in or inside the last break.
        const start = latest(now, open.clockInAt, ...open.breaks.map((b) => b.endAt));
        await trx
          .insertInto('time_breaks')
          .values({ id, entry_id: open.id, kind, start_at: start })
          .execute();
        await bump();
        await noteClamped(start);
        return { ...open, breaks: [...open.breaks, { id, kind, startAt: start, endAt: null }] };
      }
      case 'BREAK_END': {
        if (onBreak === undefined) throw new TimePunchError('TIME_NOT_ON_BREAK', 'Not on a break');
        const end = await endBreak();
        await bump();
        if (end !== null) await noteClamped(end);
        return open;
      }
      case 'CLOCK_IN':
        throw new TimePunchError('TIME_ALREADY_CLOCKED_IN', 'Already clocked in');
    }
  }

  /**
   * Lock the employee's row for this transaction: a clock-in, an added shift and a fix for
   * one person run one after another. NO KEY UPDATE: rows that merely refer to the employee
   * are not held up.
   */
  private async lockEmployee(
    trx: Transaction<Database>,
    locationId: string,
    employeeId: string,
  ): Promise<boolean> {
    const row = await trx
      .selectFrom('employees')
      .select('id')
      .where('id', '=', employeeId)
      .where('location_id', '=', locationId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    return row !== undefined;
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

  /** Which of these shifts a manager changed or added. */
  async editedIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db
      .selectFrom('time_entry_edits')
      .select('entry_id')
      .distinct()
      .where('entry_id', 'in', [...ids])
      .execute();
    return new Set(rows.map((r) => r.entry_id));
  }

  /**
   * A manager's fix (M9-T08c): the shift as it should be, at the revision they saw. The
   * before and after and the reason are written in the same transaction.
   */
  async fixShift(input: {
    locationId: string;
    shiftId: string;
    expectedRevision: number;
    next: ShiftTimes;
    editedBy: string;
    reason: string;
    now: Date;
    newId: () => string;
  }): Promise<TimeEntryRow> {
    const { locationId, shiftId, next, now, newId } = input;
    assertNotLater(next, now);
    return this.db.transaction().execute(async (trx) => {
      // The employee's row first (as addShift and a clock-in take it), then the shift.
      const owner = await trx
        .selectFrom('time_entries')
        .select('employee_id')
        .where('id', '=', shiftId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      if (owner === undefined) throw new TimeShiftError('TIME_SHIFT_NOT_FOUND', 'Shift not found');
      await this.lockEmployee(trx, locationId, owner.employee_id);
      const row = await trx
        .selectFrom('time_entries')
        .selectAll()
        .where('id', '=', shiftId)
        .where('location_id', '=', locationId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) throw new TimeShiftError('TIME_SHIFT_NOT_FOUND', 'Shift not found');
      if (row.revision !== input.expectedRevision)
        throw new TimeShiftError(
          'TIME_SHIFT_CHANGED',
          'This shift changed since you opened it: reload and try again',
        );
      const [before] = await this.withBreaks(trx, [row]);
      await this.assertNoOverlap(trx, locationId, row.employee_id, next, shiftId);
      await trx.deleteFrom('time_breaks').where('entry_id', '=', shiftId).execute();
      await this.insertBreaks(trx, shiftId, next, newId);
      await trx
        .updateTable('time_entries')
        .set({
          clock_in_at: next.clockInAt,
          clock_out_at: next.clockOutAt,
          revision: row.revision + 1,
          updated_at: now,
        })
        .where('id', '=', shiftId)
        .execute()
        .catch(reopened);
      const [after] = await this.withBreaks(trx, [
        {
          ...row,
          clock_in_at: next.clockInAt,
          clock_out_at: next.clockOutAt,
          revision: row.revision + 1,
        },
      ]);
      await trx
        .insertInto('time_entry_edits')
        .values({
          id: newId(),
          entry_id: shiftId,
          edited_by: input.editedBy,
          reason: input.reason,
          before: JSON.stringify(before),
          after: JSON.stringify(after),
          created_at: now,
        })
        .execute();
      if (after === undefined) throw new Error('Shift vanished during a fix');
      return after;
    });
  }

  /** A shift someone forgot to punch, added by a manager with the reason. */
  async addShift(input: {
    locationId: string;
    employeeId: string;
    next: ShiftTimes;
    editedBy: string;
    reason: string;
    now: Date;
    newId: () => string;
  }): Promise<TimeEntryRow> {
    const { locationId, employeeId, next, now, newId } = input;
    assertNotLater(next, now);
    return this.db.transaction().execute(async (trx) => {
      // Serialise fixes for one employee: lock their row while checking for overlaps.
      if (!(await this.lockEmployee(trx, locationId, employeeId)))
        throw new TimeShiftError('TIME_SHIFT_NOT_FOUND', 'Employee not found');
      await this.assertNoOverlap(trx, locationId, employeeId, next);
      const id = newId();
      await trx
        .insertInto('time_entries')
        .values({
          id,
          location_id: locationId,
          employee_id: employeeId,
          clock_in_at: next.clockInAt,
          clock_out_at: next.clockOutAt,
          created_at: now,
          updated_at: now,
        })
        .execute()
        .catch(reopened);
      await this.insertBreaks(trx, id, next, newId);
      const [after] = await this.withBreaks(trx, [
        {
          id,
          employee_id: employeeId,
          clock_in_at: next.clockInAt,
          clock_out_at: next.clockOutAt,
          revision: 1,
        },
      ]);
      await trx
        .insertInto('time_entry_edits')
        .values({
          id: newId(),
          entry_id: id,
          edited_by: input.editedBy,
          reason: input.reason,
          before: JSON.stringify(null),
          after: JSON.stringify(after),
          created_at: now,
        })
        .execute();
      if (after === undefined) throw new Error('Shift vanished while being added');
      return after;
    });
  }

  private async assertNoOverlap(
    trx: Transaction<Database>,
    locationId: string,
    employeeId: string,
    next: ShiftTimes,
    except?: string,
  ): Promise<void> {
    let query = trx
      .selectFrom('time_entries')
      .select('id')
      .where('location_id', '=', locationId)
      .where('employee_id', '=', employeeId)
      .where('clock_in_at', '<', next.clockOutAt ?? new Date(8.64e15))
      .where((eb) =>
        eb.or([eb('clock_out_at', 'is', null), eb('clock_out_at', '>', next.clockInAt)]),
      );
    if (except !== undefined) query = query.where('id', '!=', except);
    if ((await query.executeTakeFirst()) !== undefined)
      throw new TimeShiftError(
        'TIME_SHIFT_OVERLAP',
        'This overlaps another shift of the same person: fix that one first',
      );
  }

  private async insertBreaks(
    trx: Transaction<Database>,
    entryId: string,
    next: ShiftTimes,
    newId: () => string,
  ): Promise<void> {
    if (next.breaks.length === 0) return;
    await trx
      .insertInto('time_breaks')
      .values(
        next.breaks.map((b) => ({
          id: newId(),
          entry_id: entryId,
          kind: b.kind,
          start_at: b.startAt,
          end_at: b.endAt,
        })),
      )
      .execute()
      .catch(reopened);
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
