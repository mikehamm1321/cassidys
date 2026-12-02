import { sql, type Transaction } from 'kysely';
import {
  addDays,
  shiftConflicts,
  weekOf,
  type PlanEmployee,
  type ShiftConflict,
} from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';

/**
 * M9-T09a advance shift planning: planned shifts, the times people cannot work, publishing
 * a week, and the log of every change. Its own tables: nothing here reads or writes the
 * time clock, so a plan can never become worked or paid time.
 *
 * Every write takes one per-location lock, so a publish checks exactly the shifts and
 * unavailable times it then publishes (a shift saved at the same moment waits, and stays a
 * draft until the next publish).
 */

export interface PlannedShiftRow {
  id: string;
  employeeId: string;
  /** YYYY-MM-DD local date the shift starts. */
  date: string;
  start: string;
  end: string;
  role: string | null;
  note: string | null;
  state: 'DRAFT' | 'PUBLISHED';
  revision: number;
}

export interface UnavailableRow {
  id: string;
  employeeId: string;
  weekday: number | null;
  date: string | null;
  start: string | null;
  end: string | null;
  note: string | null;
}

export interface PlannedShiftInput {
  employeeId: string;
  date: string;
  start: string;
  end: string;
  role: string | null;
  note: string | null;
}

export interface WeekPlan {
  weekStart: string;
  weekEnd: string;
  published: { at: Date; byId: string; byName: string; count: number } | null;
  /** Shifts that start in the week (not deleted). */
  shifts: PlannedShiftRow[];
  unavailable: UnavailableRow[];
  employees: PlanEmployee[];
  /** Warnings about this week's shifts (the days either side are checked too). */
  conflicts: ShiftConflict[];
}

export class ShiftPlanError extends Error {
  override readonly name = 'ShiftPlanError';
  constructor(
    readonly code:
      | 'SHIFT_PLAN_NOT_FOUND'
      | 'SHIFT_PLAN_EMPLOYEE_NOT_FOUND'
      | 'SHIFT_PLAN_CHANGED'
      | 'SHIFT_PLAN_OTHER_WEEK'
      | 'SHIFT_PLAN_CONFLICTS',
    message: string,
    readonly conflicts: readonly ShiftConflict[] = [],
  ) {
    super(message);
  }
}

type Tx = Transaction<Database>;
type Reader = Db | Tx;

interface ShiftDbRow {
  id: string;
  employee_id: string;
  work_date: string;
  start_time: string;
  end_time: string;
  role: string | null;
  note: string | null;
  state: 'DRAFT' | 'PUBLISHED';
  revision: number;
}

const toShift = (r: ShiftDbRow): PlannedShiftRow => ({
  id: r.id,
  employeeId: r.employee_id,
  date: r.work_date,
  start: r.start_time,
  end: r.end_time,
  role: r.role,
  note: r.note,
  state: r.state,
  revision: r.revision,
});

export class ShiftPlanStore {
  /** `workweekStartsOn`: 0 = Sunday … 6 = Saturday, as for the time clock's workweek. */
  constructor(
    private readonly db: Db,
    private readonly workweekStartsOn = 0,
  ) {}

  /** The workweek (first and last date) that holds a date. */
  weekOf(date: string): { weekStart: string; weekEnd: string } {
    const weekStart = weekOf(date, this.workweekStartsOn);
    return { weekStart, weekEnd: addDays(weekStart, 6) };
  }

  /** Everything the planner shows for the week holding `date`, with its warnings. */
  async week(locationId: string, date: string): Promise<WeekPlan> {
    return this.weekIn(this.db, locationId, date);
  }

  /** The signed-in person's published shifts starting on or after a date. */
  async mine(locationId: string, employeeId: string, from: string): Promise<PlannedShiftRow[]> {
    const rows = await this.db
      .selectFrom('planned_shifts')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('employee_id', '=', employeeId)
      .where('state', '=', 'PUBLISHED')
      .where('deleted_at', 'is', null)
      .where('work_date', '>=', from)
      .orderBy('work_date')
      .orderBy('start_time')
      .orderBy('id')
      .execute();
    return rows.map(toShift);
  }

  /** A new shift: a draft until its week is published (again). */
  async createShift(input: {
    locationId: string;
    shift: PlannedShiftInput;
    editedBy: string;
    now: Date;
    newId: () => string;
  }): Promise<PlannedShiftRow> {
    const { locationId, shift, now, newId } = input;
    return this.db.transaction().execute(async (trx) => {
      await this.lock(trx, locationId);
      await this.assertEmployee(trx, locationId, shift.employeeId);
      const id = newId();
      await trx
        .insertInto('planned_shifts')
        .values({
          id,
          location_id: locationId,
          employee_id: shift.employeeId,
          work_date: shift.date,
          start_time: shift.start,
          end_time: shift.end,
          role: shift.role,
          note: shift.note,
          created_by: input.editedBy,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const after: PlannedShiftRow = { id, ...shift, state: 'DRAFT', revision: 1 };
      await this.log(trx, {
        locationId,
        subject: 'SHIFT',
        subjectId: id,
        action: 'CREATE',
        editedBy: input.editedBy,
        before: null,
        after,
        now,
        newId,
      });
      return after;
    });
  }

  /**
   * A change at the revision the manager saw. A published shift stays published (staff see
   * the change at once); the before and after go on the log either way. Moving a shift to
   * another week is refused: delete it and add it there, so each week publishes on its own.
   */
  async changeShift(input: {
    locationId: string;
    shiftId: string;
    expectedRevision: number;
    shift: PlannedShiftInput;
    editedBy: string;
    now: Date;
    newId: () => string;
  }): Promise<PlannedShiftRow> {
    const { locationId, shift, now, newId } = input;
    return this.db.transaction().execute(async (trx) => {
      await this.lock(trx, locationId);
      const before = await this.current(trx, locationId, input.shiftId, input.expectedRevision);
      if (this.weekOf(shift.date).weekStart !== this.weekOf(before.date).weekStart)
        throw new ShiftPlanError(
          'SHIFT_PLAN_OTHER_WEEK',
          'A shift cannot move to another week: delete it and add it in that week',
        );
      await this.assertEmployee(trx, locationId, shift.employeeId);
      await trx
        .updateTable('planned_shifts')
        .set({
          employee_id: shift.employeeId,
          work_date: shift.date,
          start_time: shift.start,
          end_time: shift.end,
          role: shift.role,
          note: shift.note,
          revision: before.revision + 1,
          updated_at: now,
        })
        .where('id', '=', before.id)
        .execute();
      const after: PlannedShiftRow = {
        ...before,
        ...shift,
        revision: before.revision + 1,
      };
      await this.log(trx, {
        locationId,
        subject: 'SHIFT',
        subjectId: before.id,
        action: 'CHANGE',
        editedBy: input.editedBy,
        before,
        after,
        now,
        newId,
      });
      return after;
    });
  }

  /** Removes a shift (kept, marked deleted, so the log still points at it). */
  async deleteShift(input: {
    locationId: string;
    shiftId: string;
    expectedRevision: number;
    editedBy: string;
    now: Date;
    newId: () => string;
  }): Promise<void> {
    const { locationId, now, newId } = input;
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, locationId);
      const before = await this.current(trx, locationId, input.shiftId, input.expectedRevision);
      await trx
        .updateTable('planned_shifts')
        .set({
          deleted_at: now,
          deleted_by: input.editedBy,
          revision: before.revision + 1,
          updated_at: now,
        })
        .where('id', '=', before.id)
        .execute();
      await this.log(trx, {
        locationId,
        subject: 'SHIFT',
        subjectId: before.id,
        action: 'DELETE',
        editedBy: input.editedBy,
        before,
        after: null,
        now,
        newId,
      });
    });
  }

  /** Replaces one person's list of times they cannot work; the before and after are logged. */
  async setUnavailable(input: {
    locationId: string;
    employeeId: string;
    entries: readonly Omit<UnavailableRow, 'id' | 'employeeId'>[];
    editedBy: string;
    now: Date;
    newId: () => string;
  }): Promise<UnavailableRow[]> {
    const { locationId, employeeId, now, newId } = input;
    return this.db.transaction().execute(async (trx) => {
      await this.lock(trx, locationId);
      await this.assertEmployee(trx, locationId, employeeId);
      const before = (await this.unavailableIn(trx, locationId)).filter(
        (u) => u.employeeId === employeeId,
      );
      await trx
        .deleteFrom('employee_unavailability')
        .where('location_id', '=', locationId)
        .where('employee_id', '=', employeeId)
        .execute();
      const after: UnavailableRow[] = input.entries.map((e) => ({
        id: newId(),
        employeeId,
        ...e,
      }));
      if (after.length > 0)
        await trx
          .insertInto('employee_unavailability')
          .values(
            after.map((u) => ({
              id: u.id,
              location_id: locationId,
              employee_id: employeeId,
              weekday: u.weekday,
              on_date: u.date,
              start_time: u.start,
              end_time: u.end,
              note: u.note,
              created_by: input.editedBy,
              created_at: now,
            })),
          )
          .execute();
      await this.log(trx, {
        locationId,
        subject: 'AVAILABILITY',
        subjectId: employeeId,
        action: 'SET',
        editedBy: input.editedBy,
        before,
        after,
        now,
        newId,
      });
      return after;
    });
  }

  /**
   * Publishes the week holding `date`: every draft in it becomes visible to staff. With
   * warnings it is refused unless the manager acknowledged them; the warnings checked are
   * the ones for exactly the shifts being published (the lock keeps them still).
   */
  async publishWeek(input: {
    locationId: string;
    date: string;
    acknowledgeConflicts: boolean;
    editedBy: string;
    now: Date;
    newId: () => string;
  }): Promise<WeekPlan> {
    const { locationId, now, newId } = input;
    return this.db.transaction().execute(async (trx) => {
      await this.lock(trx, locationId);
      const plan = await this.weekIn(trx, locationId, input.date);
      if (plan.conflicts.length > 0 && !input.acknowledgeConflicts)
        throw new ShiftPlanError(
          'SHIFT_PLAN_CONFLICTS',
          'This week has warnings: check them, then publish again and confirm',
          plan.conflicts,
        );
      const drafts = plan.shifts.filter((s) => s.state === 'DRAFT').map((s) => s.id);
      if (drafts.length > 0)
        await trx
          .updateTable('planned_shifts')
          .set({ state: 'PUBLISHED', updated_at: now })
          .where('id', 'in', drafts)
          .execute();
      await trx
        .insertInto('planned_shift_weeks')
        .values({
          location_id: locationId,
          week_start: plan.weekStart,
          published_at: now,
          published_by: input.editedBy,
        })
        .onConflict((oc) =>
          oc.columns(['location_id', 'week_start']).doUpdateSet((eb) => ({
            published_at: now,
            published_by: input.editedBy,
            publish_count: eb('planned_shift_weeks.publish_count', '+', 1),
          })),
        )
        .execute();
      await this.log(trx, {
        locationId,
        subject: 'WEEK',
        subjectId: plan.weekStart,
        action: 'PUBLISH',
        editedBy: input.editedBy,
        before: { published: plan.published?.at.toISOString() ?? null },
        after: {
          published: now.toISOString(),
          shiftIds: drafts,
          acknowledgedConflicts: plan.conflicts,
        },
        now,
        newId,
      });
      return this.weekIn(trx, locationId, input.date);
    });
  }

  /** The change log for one shift, availability list or week, oldest first. */
  async edits(
    locationId: string,
    subject: 'SHIFT' | 'AVAILABILITY' | 'WEEK',
    subjectId: string,
  ): Promise<{ action: string; editedBy: string; before: unknown; after: unknown; at: Date }[]> {
    const rows = await this.db
      .selectFrom('shift_plan_edits')
      .selectAll()
      .where('location_id', '=', locationId)
      .where('subject', '=', subject)
      .where('subject_id', '=', subjectId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      action: r.action,
      editedBy: r.edited_by,
      before: r.before,
      after: r.after,
      at: r.created_at,
    }));
  }

  private async weekIn(db: Reader, locationId: string, date: string): Promise<WeekPlan> {
    const { weekStart, weekEnd } = this.weekOf(date);
    // A day either side: a Saturday closing shift can run into Sunday morning's.
    const around = (
      await db
        .selectFrom('planned_shifts')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('deleted_at', 'is', null)
        .where('work_date', '>=', addDays(weekStart, -1))
        .where('work_date', '<=', addDays(weekEnd, 1))
        .orderBy('work_date')
        .orderBy('start_time')
        .orderBy('id')
        .execute()
    ).map(toShift);
    const inWeek = (s: PlannedShiftRow) => s.date >= weekStart && s.date <= weekEnd;
    const shifts = around.filter(inWeek);
    const ids = new Set(shifts.map((s) => s.id));
    const unavailable = await this.unavailableIn(db, locationId);
    const staff = await db
      .selectFrom('employees')
      .select(['id', 'display_name', 'active'])
      .where('location_id', '=', locationId)
      .orderBy('display_name')
      .orderBy('id')
      .execute();
    const all: PlanEmployee[] = staff.map((e) => ({
      id: e.id,
      displayName: e.display_name,
      active: e.active,
    }));
    const conflicts = shiftConflicts({ shifts: around, unavailable, employees: all }).filter(
      (c) => ids.has(c.shiftId) || (c.otherShiftId !== undefined && ids.has(c.otherShiftId)),
    );
    const scheduled = new Set(shifts.map((s) => s.employeeId));
    const week = await db
      .selectFrom('planned_shift_weeks')
      .innerJoin('employees', 'employees.id', 'planned_shift_weeks.published_by')
      .select([
        'planned_shift_weeks.published_at',
        'planned_shift_weeks.published_by',
        'planned_shift_weeks.publish_count',
        'employees.display_name',
      ])
      .where('planned_shift_weeks.location_id', '=', locationId)
      .where('planned_shift_weeks.week_start', '=', weekStart)
      .executeTakeFirst();
    return {
      weekStart,
      weekEnd,
      published:
        week === undefined
          ? null
          : {
              at: week.published_at,
              byId: week.published_by,
              byName: week.display_name,
              count: week.publish_count,
            },
      shifts,
      unavailable: unavailable.filter((u) => all.some((e) => e.id === u.employeeId)),
      employees: all.filter((e) => e.active || scheduled.has(e.id)),
      conflicts,
    };
  }

  private async unavailableIn(db: Reader, locationId: string): Promise<UnavailableRow[]> {
    const rows = await db
      .selectFrom('employee_unavailability')
      .selectAll()
      .where('location_id', '=', locationId)
      .orderBy('employee_id')
      .orderBy('weekday')
      .orderBy('on_date')
      .orderBy('start_time')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      weekday: r.weekday,
      date: r.on_date,
      start: r.start_time,
      end: r.end_time,
      note: r.note,
    }));
  }

  private async lock(trx: Tx, locationId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`shift-plan:${locationId}`}, 0))`.execute(
      trx,
    );
  }

  private async assertEmployee(trx: Tx, locationId: string, employeeId: string): Promise<void> {
    const found = await trx
      .selectFrom('employees')
      .select('id')
      .where('id', '=', employeeId)
      .where('location_id', '=', locationId)
      .executeTakeFirst();
    if (found === undefined)
      throw new ShiftPlanError('SHIFT_PLAN_EMPLOYEE_NOT_FOUND', 'Employee not found');
  }

  private async current(
    trx: Tx,
    locationId: string,
    shiftId: string,
    expectedRevision: number,
  ): Promise<PlannedShiftRow> {
    const row = await trx
      .selectFrom('planned_shifts')
      .selectAll()
      .where('id', '=', shiftId)
      .where('location_id', '=', locationId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new ShiftPlanError('SHIFT_PLAN_NOT_FOUND', 'Shift not found');
    if (row.revision !== expectedRevision)
      throw new ShiftPlanError(
        'SHIFT_PLAN_CHANGED',
        'This shift changed since you opened it: reload and try again',
      );
    return toShift(row);
  }

  private async log(
    trx: Tx,
    entry: {
      locationId: string;
      subject: 'SHIFT' | 'AVAILABILITY' | 'WEEK';
      subjectId: string;
      action: 'CREATE' | 'CHANGE' | 'DELETE' | 'SET' | 'PUBLISH';
      editedBy: string;
      before: unknown;
      after: unknown;
      now: Date;
      newId: () => string;
    },
  ): Promise<void> {
    await trx
      .insertInto('shift_plan_edits')
      .values({
        id: entry.newId(),
        location_id: entry.locationId,
        subject: entry.subject,
        subject_id: entry.subjectId,
        action: entry.action,
        edited_by: entry.editedBy,
        before: JSON.stringify(withoutNoteText(entry.before)),
        after: JSON.stringify(withoutNoteText(entry.after)),
        created_at: entry.now,
      })
      .execute();
  }
}

/** Stands in the change log where a note was: that there was one, never what it said. */
export const NOTE_WITHHELD = '[note]';

/**
 * The change log is append-only and kept for good, and a note is free text (a time-off note
 * may give a health reason) that the retention sweep clears from the plan itself. So the log
 * records that a note was there, not its words.
 */
function withoutNoteText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNoteText);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value))
    out[key] =
      key === 'note'
        ? typeof inner === 'string' && inner !== ''
          ? NOTE_WITHHELD
          : null
        : withoutNoteText(inner);
  return out;
}
