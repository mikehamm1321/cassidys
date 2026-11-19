import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TimeShiftSchema, TimesheetSchema, type Timesheet } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, PINS, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T08c: the manager's timesheet (rules applied), fixing a shift with a reason (before
 * and after kept), adding a forgotten shift, and the payroll CSV. Watsonville time.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('timesheet, fixes and payroll (M9-T08c)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 2026-11-09, 10:00 AM PST.
  const clock = fakeClock('2026-11-09T18:00:00Z');
  const location = systemIdGen.next();
  const punch = (action: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/time-clock/punch',
      headers: { 'x-device-token': staff.deviceToken, 'idempotency-key': systemIdGen.next() },
      payload: { pin: PINS.cashier, action },
    });
  const as = (
    who: 'manager' | 'cashier' | 'owner',
    method: 'GET' | 'PUT' | 'POST',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: staff[who].headers,
      ...(payload === undefined ? {} : { payload }),
    });
  const sheet = async (from = '2026-11-08', to = '2026-11-14'): Promise<Timesheet> => {
    const res = await as('manager', 'GET', `/v1/time-clock/timesheet?from=${from}&to=${to}`);
    expect(res.statusCode).toBe(200);
    return TimesheetSchema.parse(res.json());
  };
  const row = (t: Timesheet, employeeId: string) =>
    t.employees.find((e) => e.employee.id === employeeId);
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_timesheet'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'timesheet_api',
        name: 'Timesheet API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'timesheet_api',
        SESSION_IDLE_SECONDS: '86400',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    // The cashier works 10:00 AM to 7:30 PM with a 30-minute meal at 2 PM: 9 h.
    expect((await punch('CLOCK_IN')).statusCode).toBe(200);
    clock.set('2026-11-09T22:00:00Z');
    await punch('MEAL_START');
    clock.set('2026-11-09T22:30:00Z');
    await punch('BREAK_END');
    clock.set('2026-11-10T03:30:00Z');
    await punch('CLOCK_OUT');
    staff = await refreshLogins(app, staff);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('shows each person’s hours with the rules applied; only managers may see it', async () => {
    const t = await sheet();
    const cashier = row(t, staff.cashier.employeeId);
    expect(cashier?.days).toEqual([
      {
        workday: '2026-11-09',
        workedMinutes: 540,
        regularMinutes: 480,
        overtimeMinutes: 60,
        doubleTimeMinutes: 0,
      },
    ]);
    expect(cashier?.flags.map((f) => f.code)).toEqual(['DAILY_OVERTIME']);
    expect(cashier?.shifts[0]).toMatchObject({ edited: false, revision: 4 });
    // Everyone active is listed, worked or not (a missing punch shows).
    expect(row(t, staff.owner.employeeId)?.shifts).toEqual([]);
    expect(
      (await as('cashier', 'GET', '/v1/time-clock/timesheet?from=2026-11-08&to=2026-11-14'))
        .statusCode,
    ).toBe(403);
    expect(
      (await as('manager', 'GET', '/v1/time-clock/timesheet?from=2026-11-14&to=2026-11-08'))
        .statusCode,
    ).toBe(400);
  });

  it('says when the dates cut a workweek', async () => {
    const t = await sheet('2026-11-09', '2026-11-09');
    expect(row(t, staff.cashier.employeeId)?.flags.map((f) => f.code)).toContain('PARTIAL_WEEK');
  });

  it('a manager fixes a shift with a reason; the before and after are kept', async () => {
    const shift = row(await sheet(), staff.cashier.employeeId)?.shifts[0];
    if (shift === undefined) throw new Error('no shift');
    const fix = {
      expectedRevision: shift.revision,
      clockInAt: shift.clockInAt,
      clockOutAt: '2026-11-10T02:30:00.000Z',
      breaks: shift.breaks,
      reason: 'Left at 6:30, forgot to punch out',
    };
    const res = await as('manager', 'PUT', `/v1/time-clock/shifts/${shift.id}`, fix);
    expect(res.statusCode).toBe(200);
    expect(TimeShiftSchema.parse(res.json())).toMatchObject({
      edited: true,
      revision: shift.revision + 1,
    });
    const after = row(await sheet(), staff.cashier.employeeId);
    expect(after?.totals.workedMinutes).toBe(480);
    expect(after?.flags).toEqual([]);
    const edit = await db
      .selectFrom('time_entry_edits')
      .selectAll()
      .where('entry_id', '=', shift.id)
      .executeTakeFirstOrThrow();
    expect(edit).toMatchObject({
      edited_by: staff.manager.employeeId,
      reason: 'Left at 6:30, forgot to punch out',
    });
    expect(JSON.stringify(edit.before)).toContain('2026-11-10T03:30:00.000Z');
    expect(JSON.stringify(edit.after)).toContain('2026-11-10T02:30:00.000Z');

    // The same fix again, at the old revision: someone else changed it meanwhile.
    const stale = await as('manager', 'PUT', `/v1/time-clock/shifts/${shift.id}`, fix);
    expect([stale.statusCode, code(stale)]).toEqual([409, 'TIME_SHIFT_CHANGED']);
    const noReason = await as('manager', 'PUT', `/v1/time-clock/shifts/${shift.id}`, {
      ...fix,
      reason: ' ',
    });
    expect(noReason.statusCode).toBe(400);
    const outside = await as('manager', 'PUT', `/v1/time-clock/shifts/${shift.id}`, {
      ...fix,
      expectedRevision: shift.revision + 1,
      breaks: [
        { kind: 'MEAL', startAt: '2026-11-10T05:00:00.000Z', endAt: '2026-11-10T05:30:00.000Z' },
      ],
    });
    expect([outside.statusCode, code(outside)]).toEqual([400, 'TIME_SHIFT_INVALID']);
    expect((await as('cashier', 'PUT', `/v1/time-clock/shifts/${shift.id}`, fix)).statusCode).toBe(
      403,
    );
  });

  it('adds a shift someone forgot to punch; never one that overlaps', async () => {
    // Added after the shift ended (a time later than now is refused: audit A5-06).
    clock.set('2026-11-10T23:00:00Z');
    staff = await refreshLogins(app, staff);
    const add = {
      employeeId: staff.owner.employeeId,
      clockInAt: '2026-11-10T17:00:00.000Z',
      clockOutAt: '2026-11-10T21:00:00.000Z',
      breaks: [],
      reason: 'Forgot to clock in',
    };
    const res = await as('manager', 'POST', '/v1/time-clock/shifts', add);
    expect(res.statusCode).toBe(201);
    expect(TimeShiftSchema.parse(res.json())).toMatchObject({
      edited: true,
      employeeId: staff.owner.employeeId,
    });
    const overlap = await as('manager', 'POST', '/v1/time-clock/shifts', {
      ...add,
      clockInAt: '2026-11-10T20:00:00.000Z',
      clockOutAt: '2026-11-10T22:00:00.000Z',
    });
    expect([overlap.statusCode, code(overlap)]).toEqual([409, 'TIME_SHIFT_OVERLAP']);
    expect(row(await sheet(), staff.owner.employeeId)?.totals.workedMinutes).toBe(240);
  });

  it('exports payroll as CSV in decimal hours, a row per workday and a total per person', async () => {
    const res = await as(
      'manager',
      'GET',
      '/v1/time-clock/payroll.csv?from=2026-11-08&to=2026-11-14',
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="payroll-2026-11-08-to-2026-11-14.csv"',
    );
    const lines = res.body.trim().split('\r\n');
    expect(lines[0]).toBe('Employee,Workday,Worked hours,Regular,Overtime,Double time,Flags');
    const cashierName = row(await sheet(), staff.cashier.employeeId)?.employee.displayName ?? '?';
    expect(lines).toContain(`${cashierName},2026-11-09,8.00,8.00,0.00,0.00,`);
    expect(lines).toContain(`${cashierName},Total,8.00,8.00,0.00,0.00,`);
  });

  it('refuses a fix made before the employee punched a break, so the break is never lost', async () => {
    // Wednesday: the cashier is working; a manager opens the timesheet.
    clock.set('2026-11-11T18:00:00Z');
    expect((await punch('CLOCK_IN')).statusCode).toBe(200);
    staff = await refreshLogins(app, staff);
    const seen = row(await sheet(), staff.cashier.employeeId)?.shifts.find(
      (s) => s.clockOutAt === null,
    );
    if (seen === undefined) throw new Error('no open shift');
    // Then the cashier starts a meal, and the manager saves a fix from the older view.
    clock.set('2026-11-11T22:00:00Z');
    await punch('MEAL_START');
    const res = await as('manager', 'PUT', `/v1/time-clock/shifts/${seen.id}`, {
      expectedRevision: seen.revision,
      clockInAt: seen.clockInAt,
      clockOutAt: null,
      breaks: [],
      reason: 'Fixing the start time',
    });
    expect([res.statusCode, code(res)]).toEqual([409, 'TIME_SHIFT_CHANGED']);
    const now = row(await sheet(), staff.cashier.employeeId)?.shifts.find((s) => s.id === seen.id);
    expect(now?.breaks).toHaveLength(1);
  });
});
