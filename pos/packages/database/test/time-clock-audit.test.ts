import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  TimeClockStore,
  TimePunchError,
  TimeShiftError,
  type ShiftTimes,
  type TimePunchAction,
} from '../src/staff/time-clock';

/**
 * Audit 2026-11-19 time clock fixes: no manager times later than now and no clock-in over a
 * recorded shift (A5-06), the employee row locked for a fix (A5-06), a hub clock that
 * stepped back never leaves an end before its start (A5-08), and no clock-out while out on
 * a delivery run (A5-05). Times are Watsonville local (PST, UTC-8).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('time clock audit fixes', () => {
  let db: Db, store: TimeClockStore;
  // Thursday 2026-11-19, noon PST.
  const clock = fakeClock('2026-11-19T20:00:00Z');
  const location = systemIdGen.next();
  const newId = () => systemIdGen.next();

  const employee = async (role = 'CASHIER') => {
    const id = systemIdGen.next();
    await db
      .insertInto('employees')
      .values({
        id,
        location_id: location,
        display_name: 'Synthetic worker',
        role_id: role,
        active: true,
        pin_hash: 'test-only',
        locked_until: null,
        failed_pin_attempts: 0,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    return id;
  };
  const punch = (employeeId: string, action: TimePunchAction) =>
    store.punch({
      locationId: location,
      employeeId,
      deviceId: null,
      action,
      now: clock.now(),
      newId,
    });
  const failure = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      if (error instanceof TimePunchError || error instanceof TimeShiftError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  const times = (inAt: string, outAt: string | null, breaks: ShiftTimes['breaks'] = []) => ({
    clockInAt: new Date(inAt),
    clockOutAt: outAt === null ? null : new Date(outAt),
    breaks,
  });
  const add = (employeeId: string, next: ShiftTimes) =>
    store.addShift({
      locationId: location,
      employeeId,
      next,
      editedBy: employeeId,
      reason: 'Forgot to clock in',
      now: clock.now(),
      newId,
    });
  const fix = (shiftId: string, expectedRevision: number, editedBy: string, next: ShiftTimes) =>
    store.fixShift({
      locationId: location,
      shiftId,
      expectedRevision,
      next,
      editedBy,
      reason: 'Fixing the times',
      now: clock.now(),
      newId,
    });
  const clampAudits = async (employeeId: string) =>
    db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'target_type', 'details'])
      .where('location_id', '=', location)
      .where('actor_employee_id', '=', employeeId)
      .where('action', '=', 'TIME_PUNCH_CLAMPED')
      .orderBy('occurred_at')
      .execute();
  /**
   * Hold the employee's row in another transaction until `release` is called. NO KEY UPDATE:
   * it blocks an explicit FOR UPDATE but not the key-share lock a foreign key check takes,
   * so only a deliberate lock of the employee waits.
   */
  const holdEmployee = (employeeId: string) => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('employees')
        .select('id')
        .where('id', '=', employeeId)
        .forNoKeyUpdate()
        .execute();
      locked();
      await gate;
    });
    return { ready, release, holder };
  };
  const settledWithin = async (work: Promise<unknown>, ms: number) =>
    Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_time_clock_audit'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},'tca','Time clock audit','America/Los_Angeles','04:00','USD','{}')`.execute(
      db,
    );
    store = new TimeClockStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  describe('A5-06: no future times, no clock-in over a recorded shift, a fix locks the employee', () => {
    it('refuses an added shift with any time later than now', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const ana = await employee();
      // At noon, 09:00 to 17:00: the clock-out is five hours away.
      const later = await failure(add(ana, times('2026-11-19T17:00:00Z', '2026-11-20T01:00:00Z')));
      expect(later).toMatchObject({ code: 'TIME_SHIFT_IN_FUTURE' });
      // A clock-in later than now (still open) and a break later than now: refused too.
      expect(await failure(add(ana, times('2026-11-19T21:00:00Z', null)))).toMatchObject({
        code: 'TIME_SHIFT_IN_FUTURE',
      });
      expect(
        await failure(
          add(
            ana,
            times('2026-11-19T17:00:00Z', null, [
              {
                kind: 'MEAL',
                startAt: new Date('2026-11-19T19:30:00Z'),
                endAt: new Date('2026-11-19T20:30:00Z'),
              },
            ]),
          ),
        ),
      ).toMatchObject({ code: 'TIME_SHIFT_IN_FUTURE' });
      // Up to now is fine.
      const ok = await add(ana, times('2026-11-19T17:00:00Z', '2026-11-19T20:00:00Z'));
      expect(ok.clockOutAt?.toISOString()).toBe('2026-11-19T20:00:00.000Z');
      expect(
        await db.selectFrom('time_entries').select('id').where('employee_id', '=', ana).execute(),
      ).toHaveLength(1);
    });

    it('refuses a fixed shift with a time later than now', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const ben = await employee();
      const shift = await add(ben, times('2026-11-19T16:00:00Z', '2026-11-19T18:00:00Z'));
      const refused = await failure(
        fix(shift.id, shift.revision, ben, times('2026-11-19T16:00:00Z', '2026-11-19T22:00:00Z')),
      );
      expect(refused).toMatchObject({ code: 'TIME_SHIFT_IN_FUTURE' });
      const [row] = await store.shifts(
        location,
        { from: new Date('2026-11-19T00:00:00Z'), to: new Date('2026-11-20T00:00:00Z') },
        ben,
      );
      expect(row?.clockOutAt?.toISOString()).toBe('2026-11-19T18:00:00.000Z');
    });

    it('refuses a clock-in over a recorded shift and names that shift’s times', async () => {
      // Data written before this fix (or with the hub clock ahead): 09:00 to 17:00 PST.
      clock.set('2026-11-19T20:30:00Z');
      const cal = await employee();
      const existing = systemIdGen.next();
      await db
        .insertInto('time_entries')
        .values({
          id: existing,
          location_id: location,
          employee_id: cal,
          clock_in_at: new Date('2026-11-19T17:00:00Z'),
          clock_out_at: new Date('2026-11-20T01:00:00Z'),
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      // 12:30 PM: they punch in.
      const refused = await failure(punch(cal, 'CLOCK_IN'));
      expect(refused).toBeInstanceOf(TimePunchError);
      expect(refused).toMatchObject({
        code: 'TIME_SHIFT_OVERLAP',
        overlap: {
          clockInAt: new Date('2026-11-19T17:00:00Z'),
          clockOutAt: new Date('2026-11-20T01:00:00Z'),
        },
      });
      expect(await store.openShift(location, cal)).toBeUndefined();
      // Once the shift ends before now, clocking in works.
      clock.set('2026-11-20T01:30:00Z');
      expect((await punch(cal, 'CLOCK_IN')).clockOutAt).toBeNull();
    });

    it('a clock-in right at the end of a recorded shift is not an overlap', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const dee = await employee();
      await add(dee, times('2026-11-19T17:00:00Z', '2026-11-19T20:00:00Z'));
      expect((await punch(dee, 'CLOCK_IN')).clockInAt.toISOString()).toBe(
        '2026-11-19T20:00:00.000Z',
      );
    });

    it('a manager’s fix waits for the employee’s row, as adding a shift does', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const eve = await employee();
      const shift = await add(eve, times('2026-11-19T16:00:00Z', '2026-11-19T18:00:00Z'));
      const held = holdEmployee(eve);
      await held.ready;
      const fixing = fix(
        shift.id,
        shift.revision,
        eve,
        times('2026-11-19T16:30:00Z', '2026-11-19T18:00:00Z'),
      );
      expect(await settledWithin(fixing, 300)).toBe(false);
      held.release();
      await held.holder;
      expect((await fixing).clockInAt.toISOString()).toBe('2026-11-19T16:30:00.000Z');
    });

    it('a clock-in waits for the employee’s row too, so it cannot race an added shift', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const fay = await employee();
      const held = holdEmployee(fay);
      await held.ready;
      const punching = punch(fay, 'CLOCK_IN');
      expect(await settledWithin(punching, 300)).toBe(false);
      held.release();
      await held.holder;
      expect((await punching).clockOutAt).toBeNull();
    });
  });

  describe('A5-08: the hub clock stepped back before the shift', () => {
    it('clock-out is clamped to the clock-in and noted on the audit log, never a database error', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const gus = await employee();
      const shift = await punch(gus, 'CLOCK_IN');
      clock.set('2026-11-19T19:50:00Z');
      const out = await punch(gus, 'CLOCK_OUT');
      expect(out.clockOutAt?.toISOString()).toBe('2026-11-19T20:00:00.000Z');
      expect(await store.openShift(location, gus)).toBeUndefined();
      expect(await clampAudits(gus)).toEqual([
        {
          action: 'TIME_PUNCH_CLAMPED',
          actor_employee_id: gus,
          target_type: 'time_entry',
          details: {
            action: 'CLOCK_OUT',
            entryId: shift.id,
            clockAt: '2026-11-19T19:50:00.000Z',
            recordedAt: '2026-11-19T20:00:00.000Z',
          },
        },
      ]);
    });

    it('a break end is clamped to the break start; a break start to the clock-in', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const hal = await employee();
      await punch(hal, 'CLOCK_IN');
      clock.set('2026-11-19T19:00:00Z');
      const meal = await punch(hal, 'MEAL_START');
      expect(meal.breaks[0]?.startAt.toISOString()).toBe('2026-11-19T20:00:00.000Z');
      clock.set('2026-11-19T21:00:00Z');
      await punch(hal, 'BREAK_END');
      clock.set('2026-11-19T21:30:00Z');
      await punch(hal, 'REST_START');
      clock.set('2026-11-19T21:20:00Z');
      const ended = await punch(hal, 'BREAK_END');
      expect(ended.breaks.map((b) => [b.startAt.toISOString(), b.endAt?.toISOString()])).toEqual([
        ['2026-11-19T20:00:00.000Z', '2026-11-19T21:00:00.000Z'],
        ['2026-11-19T21:30:00.000Z', '2026-11-19T21:30:00.000Z'],
      ]);
      expect((await clampAudits(hal)).map((a) => (a.details as { action: string }).action)).toEqual(
        ['MEAL_START', 'BREAK_END'],
      );
    });

    it('clocking out on a break that started after "now" ends both at the break start', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const ivy = await employee();
      await punch(ivy, 'CLOCK_IN');
      clock.set('2026-11-19T22:00:00Z');
      await punch(ivy, 'REST_START');
      clock.set('2026-11-19T21:00:00Z');
      const out = await punch(ivy, 'CLOCK_OUT');
      expect(out.clockOutAt?.toISOString()).toBe('2026-11-19T22:00:00.000Z');
      expect(out.breaks[0]?.endAt?.toISOString()).toBe('2026-11-19T22:00:00.000Z');
      expect(await clampAudits(ivy)).toHaveLength(1);
    });

    it('an ordinary punch writes no audit row', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const jo = await employee();
      await punch(jo, 'CLOCK_IN');
      clock.set('2026-11-19T21:00:00Z');
      await punch(jo, 'CLOCK_OUT');
      expect(await clampAudits(jo)).toEqual([]);
    });
  });

  describe('A5-05: no clock-out while out on a delivery run', () => {
    const depart = async (driver: string, at: Date) => {
      const shiftId = systemIdGen.next();
      const runId = systemIdGen.next();
      await db
        .insertInto('driver_shifts')
        .values({
          id: shiftId,
          location_id: location,
          employee_id: driver,
          bank_cents: 0,
          status: 'OPEN',
          availability: 'AVAILABLE',
          version: 1,
          opened_at: at,
          closed_at: null,
        })
        .execute();
      await db
        .insertInto('delivery_runs')
        .values({
          id: runId,
          location_id: location,
          shift_id: shiftId,
          employee_id: driver,
          version: 1,
          status: 'DEPARTED',
          departed_at: at,
          returned_at: null,
        })
        .execute();
      return runId;
    };

    it('refuses the clock-out with ACTIVE_RUN until the run is back', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const kim = await employee('DRIVER');
      await punch(kim, 'CLOCK_IN');
      clock.set('2026-11-19T21:00:00Z');
      const runId = await depart(kim, clock.now());
      clock.set('2026-11-19T21:30:00Z');
      const refused = await failure(punch(kim, 'CLOCK_OUT'));
      expect(refused).toMatchObject({
        code: 'ACTIVE_RUN',
        message: 'You are still out on a delivery run. Clock out when you are back.',
      });
      expect((await store.openShift(location, kim))?.clockOutAt).toBeNull();
      // Breaks are not held up.
      await punch(kim, 'REST_START');
      await punch(kim, 'BREAK_END');
      await db
        .updateTable('delivery_runs')
        .set({ status: 'RETURNED', returned_at: clock.now() })
        .where('id', '=', runId)
        .execute();
      expect((await punch(kim, 'CLOCK_OUT')).clockOutAt?.toISOString()).toBe(
        '2026-11-19T21:30:00.000Z',
      );
    });

    it('a manager’s fix can still close the shift during a run', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const lou = await employee('DRIVER');
      const open = await punch(lou, 'CLOCK_IN');
      clock.set('2026-11-19T21:00:00Z');
      await depart(lou, clock.now());
      const closed = await fix(
        open.id,
        open.revision,
        lou,
        times('2026-11-19T20:00:00Z', '2026-11-19T21:00:00Z'),
      );
      expect(closed.clockOutAt?.toISOString()).toBe('2026-11-19T21:00:00.000Z');
    });

    it('another driver’s run does not hold anyone up', async () => {
      clock.set('2026-11-19T20:00:00Z');
      const max = await employee('DRIVER');
      const ned = await employee('DRIVER');
      await punch(max, 'CLOCK_IN');
      await depart(ned, clock.now());
      clock.set('2026-11-19T20:30:00Z');
      expect((await punch(max, 'CLOCK_OUT')).clockOutAt).not.toBeNull();
    });
  });
});
