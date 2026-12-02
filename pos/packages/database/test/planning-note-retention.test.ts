import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { privacySweep } from '../src/customers/privacy';

/**
 * Shift-planning notes (a time-off note may hold a health reason) are cleared by the retention
 * sweep once the shift or the time off ended more than `planningNoteRetentionDays` ago. The
 * rows stay: they are the schedule's history.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('planning note retention', () => {
  let db: Db;
  const locationId = systemIdGen.next();
  const employeeId = systemIdGen.next();
  const at = new Date('2026-06-01T12:00:00.000Z');
  // The shop is in New York: dates and times on the plan are its local wall clock.
  const now = new Date('2026-11-10T12:00:00.000Z');
  const ids = {
    oldShift: systemIdGen.next(),
    oldOvernight: systemIdGen.next(),
    oldDeleted: systemIdGen.next(),
    recentShift: systemIdGen.next(),
    edgeOvernight: systemIdGen.next(),
    oldOff: systemIdGen.next(),
    oldTimedOff: systemIdGen.next(),
    recentOff: systemIdGen.next(),
    weekly: systemIdGen.next(),
  };

  const shift = (id: string, date: string, start: string, end: string, deleted = false) => ({
    id,
    location_id: locationId,
    employee_id: employeeId,
    work_date: date,
    start_time: start,
    end_time: end,
    role: null,
    note: `note ${id}`,
    created_by: employeeId,
    created_at: at,
    updated_at: at,
    deleted_at: deleted ? at : null,
    deleted_by: deleted ? employeeId : null,
  });
  const off = (
    id: string,
    when: { weekday?: number; date?: string; start?: string; end?: string },
  ) => ({
    id,
    location_id: locationId,
    employee_id: employeeId,
    weekday: when.weekday ?? null,
    on_date: when.date ?? null,
    start_time: when.start ?? null,
    end_time: when.end ?? null,
    note: `note ${id}`,
    created_by: employeeId,
    created_at: at,
  });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_planning_note_retention');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Planning shop',
        timezone: 'America/New_York',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: locationId,
        display_name: 'Manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: at,
        updated_at: at,
      })
      .execute();
    // 90 days before `now` is 2026-08-12 12:00 UTC (08:00 in New York).
    await db
      .insertInto('planned_shifts')
      .values([
        shift(ids.oldShift, '2026-07-01', '16:00', '22:00'),
        shift(ids.oldOvernight, '2026-08-10', '20:00', '02:00'),
        shift(ids.oldDeleted, '2026-07-02', '11:00', '15:00', true),
        shift(ids.recentShift, '2026-10-01', '16:00', '22:00'),
        // Ends 2026-08-12 09:00 New York: an hour after the cut-off, so it is kept.
        shift(ids.edgeOvernight, '2026-08-11', '22:00', '09:00'),
      ])
      .execute();
    await db
      .insertInto('employee_unavailability')
      .values([
        off(ids.oldOff, { date: '2026-07-04' }),
        off(ids.oldTimedOff, { date: '2026-08-11', start: '09:00', end: '13:00' }),
        off(ids.recentOff, { date: '2026-10-20' }),
        // Every Monday: it never ends, so its note stays.
        off(ids.weekly, { weekday: 1 }),
      ])
      .execute();
  });

  afterAll(async () => {
    await db.destroy();
  });

  const notes = async () => {
    const shifts = await db
      .selectFrom('planned_shifts')
      .select(['id', 'note'])
      .where('location_id', '=', locationId)
      .execute();
    const offs = await db
      .selectFrom('employee_unavailability')
      .select(['id', 'note'])
      .where('location_id', '=', locationId)
      .execute();
    return new Map([...shifts, ...offs].map((r) => [r.id, r.note]));
  };

  it('clears old shift and time-off notes, keeps recent ones and the rows, and is idempotent', async () => {
    const first = await privacySweep(db, { now, callerRetentionDays: 90 });
    expect(first.planningNotesCleared).toBe(5);
    const after = await notes();
    expect(after.size).toBe(9);
    for (const id of [ids.oldShift, ids.oldOvernight, ids.oldDeleted, ids.oldOff, ids.oldTimedOff])
      expect(after.get(id)).toBeNull();
    for (const id of [ids.recentShift, ids.edgeOvernight, ids.recentOff, ids.weekly])
      expect(after.get(id)).toBe(`note ${id}`);

    const second = await privacySweep(db, { now, callerRetentionDays: 90 });
    expect(second.planningNotesCleared).toBe(0);
    expect(await notes()).toEqual(after);
  });

  it('takes its own period, at least one day', async () => {
    const swept = await privacySweep(db, {
      now,
      callerRetentionDays: 90,
      planningNoteRetentionDays: 30,
    });
    // The overnight shift ending 2026-08-12 and the 2026-10-01 shift are now past 30 days.
    expect(swept.planningNotesCleared).toBe(2);
    expect((await notes()).get(ids.recentOff)).toBe(`note ${ids.recentOff}`);
    await expect(
      privacySweep(db, { now, callerRetentionDays: 90, planningNoteRetentionDays: 0 }),
    ).rejects.toThrow('planningNoteRetentionDays');
  });
});
