import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { ShiftPlanError, ShiftPlanStore, type PlannedShiftInput } from '../src/staff/shift-plan';

/**
 * M9-T09a planned shifts in PostgreSQL: drafts, warnings, publishing a week (refused with
 * warnings unless acknowledged), changes after publishing on the log, and staff seeing only
 * their own published shifts. The week of Sunday 2026-11-15.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('shift plan store (M9-T09a)', () => {
  let db: Db, store: ShiftPlanStore;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  const manager = systemIdGen.next();
  const ana = systemIdGen.next();
  const ben = systemIdGen.next();
  const gone = systemIdGen.next();
  const newId = () => systemIdGen.next();
  const shift = (employeeId: string, date: string, start: string, end: string) => ({
    employeeId,
    date,
    start,
    end,
    role: null,
    note: null,
  });
  const add = (s: PlannedShiftInput) =>
    store.createShift({
      locationId: location,
      shift: s,
      editedBy: manager,
      now: clock.now(),
      newId,
    });
  const refusal = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      if (error instanceof ShiftPlanError) return error.code;
      throw error;
    }
    return 'ACCEPTED';
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_shift_plan'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},'sp','Shift plan','America/Los_Angeles','04:00','USD','{}')`.execute(
      db,
    );
    for (const [id, name, active] of [
      [manager, 'Manager', true],
      [ana, 'Ana', true],
      [ben, 'Ben', true],
      [gone, 'Cal', false],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: name,
          role_id: id === manager ? 'MANAGER' : 'CASHIER',
          active,
          pin_hash: 'test-only',
          locked_until: null,
          failed_pin_attempts: 0,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    store = new ShiftPlanStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('drafts shifts, overnight included, and lists them by week with warnings', async () => {
    const close = await add(shift(ana, '2026-11-20', '17:00', '01:00'));
    expect(close).toMatchObject({ state: 'DRAFT', revision: 1, date: '2026-11-20' });
    // The Saturday morning shift starts before the Friday close ends.
    const early = await add(shift(ana, '2026-11-21', '00:30', '08:00'));
    await add(shift(ben, '2026-11-17', '10:00', '16:00'));
    const week = await store.week(location, '2026-11-18');
    expect(week).toMatchObject({ weekStart: '2026-11-15', weekEnd: '2026-11-21', published: null });
    expect(week.shifts.map((s) => s.date)).toEqual(['2026-11-17', '2026-11-20', '2026-11-21']);
    expect(week.conflicts.map((c) => [c.code, c.shiftId, c.otherShiftId])).toEqual([
      ['SHIFT_OVERLAP', close.id, early.id],
    ]);
    // Only active people are listed when they have no shift.
    expect(week.employees.map((e) => e.displayName)).toEqual(['Ana', 'Ben', 'Manager']);
    await store.deleteShift({
      locationId: location,
      shiftId: early.id,
      expectedRevision: 1,
      editedBy: manager,
      now: clock.now(),
      newId,
    });
    expect((await store.week(location, '2026-11-15')).conflicts).toEqual([]);
  });

  it('warns about unavailable times and inactive people, and logs availability changes', async () => {
    const set = await store.setUnavailable({
      locationId: location,
      employeeId: ben,
      entries: [{ weekday: 2, date: null, start: '09:00', end: '15:00', note: 'School' }],
      editedBy: manager,
      now: clock.now(),
      newId,
    });
    const cal = await add(shift(gone, '2026-11-19', '11:00', '15:00'));
    const week = await store.week(location, '2026-11-15');
    expect(week.conflicts.map((c) => [c.code, c.unavailableId ?? null])).toEqual([
      ['SHIFT_UNAVAILABLE', set[0]?.id],
      ['SHIFT_INACTIVE_EMPLOYEE', null],
    ]);
    // Someone inactive with a shift this week is listed, so the shift shows.
    expect(week.employees.map((e) => e.displayName)).toContain('Cal');
    expect(await store.edits(location, 'AVAILABILITY', ben)).toEqual([
      // The log is kept for good, so it records that there was a note, never its words
      // (a deliberate change, 2026-11-11: this used to expect the note text).
      expect.objectContaining({
        action: 'SET',
        editedBy: manager,
        before: [],
        after: set.map((u) => ({ ...u, note: '[note]' })),
      }),
    ]);
    expect(JSON.stringify(await store.edits(location, 'AVAILABILITY', ben))).not.toContain(
      'School',
    );
    await store.deleteShift({
      locationId: location,
      shiftId: cal.id,
      expectedRevision: 1,
      editedBy: manager,
      now: clock.now(),
      newId,
    });
  });

  it('publishing with warnings needs the acknowledgement; then drafts are published', async () => {
    const publish = (acknowledgeConflicts: boolean) =>
      store.publishWeek({
        locationId: location,
        date: '2026-11-21',
        acknowledgeConflicts,
        editedBy: manager,
        now: clock.now(),
        newId,
      });
    expect(await refusal(publish(false))).toBe('SHIFT_PLAN_CONFLICTS');
    expect(
      (await store.week(location, '2026-11-15')).shifts.every((s) => s.state === 'DRAFT'),
    ).toBe(true);
    const week = await publish(true);
    expect(week.shifts.every((s) => s.state === 'PUBLISHED')).toBe(true);
    expect(week.published).toMatchObject({ byId: manager, byName: 'Manager', count: 1 });
    const log = await store.edits(location, 'WEEK', '2026-11-15');
    expect(log).toHaveLength(1);
    expect(log[0]?.after).toMatchObject({ shiftIds: week.shifts.map((s) => s.id) });
  });

  it('a change after publishing stays published and keeps who, when, before and after', async () => {
    const week = await store.week(location, '2026-11-15');
    const close = week.shifts.find((s) => s.employeeId === ana);
    if (close === undefined) throw new Error('no shift');
    clock.set('2026-11-12T20:00:00Z');
    const changed = await store.changeShift({
      locationId: location,
      shiftId: close.id,
      expectedRevision: close.revision,
      shift: { ...shift(ana, '2026-11-20', '16:00', '00:00'), role: 'Closer' },
      editedBy: manager,
      now: clock.now(),
      newId,
    });
    expect(changed).toMatchObject({
      state: 'PUBLISHED',
      revision: 2,
      end: '00:00',
      role: 'Closer',
    });
    const log = await store.edits(location, 'SHIFT', close.id);
    expect(log.map((e) => e.action)).toEqual(['CREATE', 'CHANGE']);
    expect(log[1]).toEqual({
      action: 'CHANGE',
      editedBy: manager,
      at: new Date('2026-11-12T20:00:00Z'),
      before: { ...close },
      after: { ...changed },
    });
    // A stale revision, or a move to another week, is refused.
    const again = {
      locationId: location,
      shiftId: close.id,
      shift: shift(ana, '2026-11-20', '15:00', '23:00'),
      editedBy: manager,
      now: clock.now(),
      newId,
    };
    expect(await refusal(store.changeShift({ ...again, expectedRevision: 1 }))).toBe(
      'SHIFT_PLAN_CHANGED',
    );
    expect(
      await refusal(
        store.changeShift({
          ...again,
          expectedRevision: 2,
          shift: shift(ana, '2026-11-22', '15:00', '23:00'),
        }),
      ),
    ).toBe('SHIFT_PLAN_OTHER_WEEK');
  });

  it('a new shift in a published week waits as a draft; staff see only their own published ones', async () => {
    const extra = await add(shift(ana, '2026-11-18', '11:00', '14:00'));
    expect(extra.state).toBe('DRAFT');
    expect(
      (await store.week(location, '2026-11-15')).shifts.filter((s) => s.state === 'DRAFT'),
    ).toHaveLength(1);
    const mine = await store.mine(location, ana, '2026-11-15');
    expect(mine.map((s) => [s.date, s.start, s.state])).toEqual([
      ['2026-11-20', '16:00', 'PUBLISHED'],
    ]);
    expect((await store.mine(location, ana, '2026-11-21')).length).toBe(0);
    expect((await store.mine(location, ben, '2026-11-01')).map((s) => s.employeeId)).toEqual([ben]);
  });

  it('refuses an unknown person and a deleted shift', async () => {
    expect(await refusal(add(shift(systemIdGen.next(), '2026-11-18', '11:00', '14:00')))).toBe(
      'SHIFT_PLAN_EMPLOYEE_NOT_FOUND',
    );
    const s = await add(shift(ben, '2026-11-19', '11:00', '14:00'));
    const del = {
      locationId: location,
      shiftId: s.id,
      expectedRevision: 1,
      editedBy: manager,
      now: clock.now(),
      newId,
    };
    await store.deleteShift(del);
    expect(await refusal(store.deleteShift(del))).toBe('SHIFT_PLAN_NOT_FOUND');
    expect((await store.edits(location, 'SHIFT', s.id)).map((e) => e.action)).toEqual([
      'CREATE',
      'DELETE',
    ]);
  });

  it('never writes to the time clock', async () => {
    const count = await db
      .selectFrom('time_entries')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    expect(count.n).toBe(0);
  });
});
