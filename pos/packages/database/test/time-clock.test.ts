import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { TimeClockStore, TimePunchError, type TimePunchAction } from '../src/staff/time-clock';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('time clock store (M9-T08b)', () => {
  let db: Db, store: TimeClockStore;
  const clock = fakeClock('2026-11-09T18:00:00Z');
  const location = systemIdGen.next();
  const ana = systemIdGen.next();
  const ben = systemIdGen.next();
  const punch = (employeeId: string, action: TimePunchAction) =>
    store.punch({
      locationId: location,
      employeeId,
      deviceId: null,
      action,
      now: clock.now(),
      newId: () => systemIdGen.next(),
    });
  const refused = async (employeeId: string, action: TimePunchAction) => {
    try {
      await punch(employeeId, action);
    } catch (error) {
      if (error instanceof TimePunchError) return error.code;
      throw error;
    }
    return 'ACCEPTED';
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_time_clock'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},'tc','Time clock','America/Los_Angeles','04:00','USD','{}')`.execute(
      db,
    );
    for (const id of [ana, ben])
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: 'Synthetic cook',
          role_id: 'CASHIER',
          active: true,
          pin_hash: 'test-only',
          locked_until: null,
          failed_pin_attempts: 0,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    store = new TimeClockStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('clocks in, takes a meal, ends it, clocks out', async () => {
    const shift = await punch(ana, 'CLOCK_IN');
    expect(shift).toMatchObject({ employeeId: ana, clockOutAt: null, breaks: [] });
    clock.advanceMinutes(240);
    await punch(ana, 'MEAL_START');
    clock.advanceMinutes(30);
    await punch(ana, 'BREAK_END');
    clock.advanceMinutes(240);
    const out = await punch(ana, 'CLOCK_OUT');
    expect(out.clockOutAt?.toISOString()).toBe('2026-11-10T02:30:00.000Z');
    expect(out.breaks.map((b) => [b.kind, b.endAt?.toISOString()])).toEqual([
      ['MEAL', '2026-11-09T22:30:00.000Z'],
    ]);
    expect(await store.openShift(location, ana)).toBeUndefined();
  });

  it('refuses punches that do not fit: twice in, out when not in, two breaks, end with none', async () => {
    expect(await refused(ben, 'CLOCK_OUT')).toBe('TIME_NOT_CLOCKED_IN');
    expect(await refused(ben, 'MEAL_START')).toBe('TIME_NOT_CLOCKED_IN');
    expect(await refused(ben, 'CLOCK_IN')).toBe('ACCEPTED');
    expect(await refused(ben, 'CLOCK_IN')).toBe('TIME_ALREADY_CLOCKED_IN');
    expect(await refused(ben, 'BREAK_END')).toBe('TIME_NOT_ON_BREAK');
    expect(await refused(ben, 'REST_START')).toBe('ACCEPTED');
    expect(await refused(ben, 'MEAL_START')).toBe('TIME_ALREADY_ON_BREAK');
  });

  it('clocking out on a break ends the break at the same moment', async () => {
    clock.advanceMinutes(10);
    const out = await punch(ben, 'CLOCK_OUT');
    expect(out.breaks[0]?.endAt?.getTime()).toBe(out.clockOutAt?.getTime());
  });

  it('two taps at once make one shift, never two', async () => {
    clock.advanceMinutes(60);
    const results = await Promise.allSettled([punch(ana, 'CLOCK_IN'), punch(ana, 'CLOCK_IN')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    // The loser gets the same answer as a second tap, not a database error.
    const lost = results.find((r) => r.status === 'rejected');
    expect(lost?.status === 'rejected' ? (lost.reason as TimePunchError).code : 'none').toBe(
      'TIME_ALREADY_CLOCKED_IN',
    );
    const open = await db
      .selectFrom('time_entries')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('employee_id', '=', ana)
      .where('clock_out_at', 'is', null)
      .executeTakeFirstOrThrow();
    expect(Number(open.n)).toBe(1);
    await punch(ana, 'CLOCK_OUT');
  });

  it('lists shifts started in a range, with their breaks, for one employee or all', async () => {
    const all = await store.shifts(location, {
      from: new Date('2026-11-09T00:00:00Z'),
      to: new Date('2026-11-11T00:00:00Z'),
    });
    expect(all.map((s) => s.employeeId).sort()).toEqual([ana, ana, ben].sort());
    const only = await store.shifts(
      location,
      { from: new Date('2026-11-09T00:00:00Z'), to: new Date('2026-11-11T00:00:00Z') },
      ben,
    );
    expect(only).toHaveLength(1);
    expect(only[0]?.breaks[0]?.kind).toBe('REST');
    expect(
      await store.shifts(location, {
        from: new Date('2026-11-12T00:00:00Z'),
        to: new Date('2026-11-13T00:00:00Z'),
      }),
    ).toEqual([]);
  });

  it('a clock-in racing another (neither saw an open shift) gets a clear answer, not a crash', async () => {
    // Hold a second clock-in open in its own transaction, so the punch below sees no open
    // shift, inserts, and waits on the unique index until the first one commits.
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = db.transaction().execute(async (trx) => {
      await trx
        .insertInto('time_entries')
        .values({
          id: systemIdGen.next(),
          location_id: location,
          employee_id: ben,
          clock_in_at: clock.now(),
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      await gate;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const racing = punch(ben, 'CLOCK_IN');
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await holder;
    await expect(racing).rejects.toMatchObject({ code: 'TIME_ALREADY_CLOCKED_IN' });
  });
});
