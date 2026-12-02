import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  MyPlannedShiftsSchema,
  PlannedShiftSchema,
  ShiftPlanWeekSchema,
  type PlannedShift,
  type ShiftPlanWeek,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, StaffStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T09a advance shift planning through the hub: managers draft, see warnings, publish
 * (warnings need the acknowledgement) and change a published week (logged); staff read only
 * their own published shifts; a cashier cannot plan; Save pressed twice makes one shift; and
 * planned shifts never change the time clock, payroll or labor report (byte for byte).
 * Today is Tuesday 2026-11-10, 10 AM in Watsonville.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('shift planning (M9-T09a)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next();
  const formerId = systemIdGen.next();
  let n = 0;
  const as = (
    who: 'owner' | 'manager' | 'cashier',
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    key = `plan-${String(++n)}`,
  ) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, 'idempotency-key': key },
      ...(payload === undefined ? {} : { payload }),
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;
  const week = async (date: string): Promise<ShiftPlanWeek> => {
    const res = await as('manager', 'GET', `/v1/shift-plan/weeks/${date}`);
    expect(res.statusCode).toBe(200);
    return ShiftPlanWeekSchema.parse(res.json());
  };
  const add = async (
    employeeId: string,
    date: string,
    start: string,
    end: string,
    extra: object = {},
  ): Promise<PlannedShift> => {
    const res = await as('manager', 'POST', '/v1/shift-plan/shifts', {
      employeeId,
      date,
      start,
      end,
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    return PlannedShiftSchema.parse(res.json());
  };
  /** What the time clock and the labor report send, as text. */
  const payrollViews = async () => {
    const range = 'from=2026-11-08&to=2026-11-21';
    const views = [
      await as('owner', 'GET', `/v1/reports/labor?${range}`),
      await as('manager', 'GET', `/v1/time-clock/payroll.csv?${range}`),
      await as('manager', 'GET', `/v1/time-clock/timesheet?${range}`),
    ];
    for (const v of views) expect(v.statusCode).toBe(200);
    return views.map((v) => v.body);
  };
  let before: string[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_shift_plan'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'shift_plan_api',
        name: 'Shift plan API',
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
        LOCATION_ID: 'shift_plan_api',
        SESSION_IDLE_SECONDS: '86400',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    // Someone who left: still on the list, no longer active.
    await new StaffStore(db).createEmployee({
      id: formerId,
      locationId: location,
      displayName: 'Former cook',
      roleId: 'CASHIER',
      pinHash: 'test-only',
      now: clock.now(),
    });
    await db.updateTable('employees').set({ active: false }).where('id', '=', formerId).execute();

    // Worked time this week, with a pay rate, so the labor report has figures to keep.
    const cashier = staff.cashier.employeeId;
    expect(
      (
        await as('owner', 'POST', `/v1/staff/${cashier}/pay-rates`, {
          hourlyCents: 1800,
          effectiveFrom: '2026-11-01',
          reason: 'Starting rate',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await as('manager', 'POST', '/v1/time-clock/shifts', {
          employeeId: cashier,
          clockInAt: '2026-11-09T18:00:00.000Z',
          clockOutAt: '2026-11-10T01:00:00.000Z',
          breaks: [],
          reason: 'Monday',
        })
      ).statusCode,
    ).toBe(201);
    before = await payrollViews();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('a cashier cannot use the planning routes', async () => {
    const id = systemIdGen.next();
    const shift = {
      employeeId: staff.cashier.employeeId,
      date: '2026-11-16',
      start: '10:00',
      end: '14:00',
    };
    for (const [method, url, payload] of [
      ['GET', '/v1/shift-plan/weeks/2026-11-15', undefined],
      ['POST', '/v1/shift-plan/shifts', shift],
      ['PUT', `/v1/shift-plan/shifts/${id}`, { ...shift, expectedRevision: 1 }],
      ['DELETE', `/v1/shift-plan/shifts/${id}?expectedRevision=1`, undefined],
      ['PUT', `/v1/shift-plan/availability/${staff.cashier.employeeId}`, { unavailable: [] }],
      ['POST', '/v1/shift-plan/weeks/2026-11-15/publish', { acknowledgeConflicts: true }],
    ] as const) {
      const res = await as('cashier', method, url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(
      await db.selectFrom('planned_shifts').select('id').execute(),
      'nothing was saved',
    ).toEqual([]);
  });

  it('pressing Save twice makes one shift', async () => {
    const body = {
      employeeId: staff.cashier.employeeId,
      date: '2026-11-16',
      start: '10:00',
      end: '16:00',
      role: 'Counter',
    };
    const first = await as('manager', 'POST', '/v1/shift-plan/shifts', body, 'save-once');
    const second = await as('manager', 'POST', '/v1/shift-plan/shifts', body, 'save-once');
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json<PlannedShift>().id).toBe(first.json<PlannedShift>().id);
    const rows = await db.selectFrom('planned_shifts').select('id').execute();
    expect(rows).toHaveLength(1);
    expect(first.json()).toMatchObject({ state: 'DRAFT', overnight: false, role: 'Counter' });
  });

  it('shows the week with an overnight shift and its warnings; warnings never block saving', async () => {
    const cashier = staff.cashier.employeeId;
    // Friday close to 1 AM, and a Saturday shift starting at midnight: they overlap.
    const close = await add(cashier, '2026-11-20', '17:00', '01:00');
    expect(close.overnight).toBe(true);
    const early = await add(cashier, '2026-11-21', '00:00', '06:00');
    // Every Wednesday the cashier cannot work 9 to 3.
    const set = await as('manager', 'PUT', `/v1/shift-plan/availability/${cashier}`, {
      unavailable: [{ weekday: 3, date: null, start: '09:00', end: '15:00', note: 'School' }],
    });
    expect(set.statusCode).toBe(200);
    const wednesday = await add(cashier, '2026-11-18', '12:00', '18:00');
    const former = await add(formerId, '2026-11-19', '11:00', '15:00');
    const w = await week('2026-11-18');
    expect(w).toMatchObject({
      weekStart: '2026-11-15',
      weekEnd: '2026-11-21',
      timeZone: 'America/Los_Angeles',
      published: null,
      draftCount: 5,
    });
    expect(w.conflicts.map((c) => [c.code, c.shiftId])).toEqual([
      ['SHIFT_UNAVAILABLE', wednesday.id],
      ['SHIFT_INACTIVE_EMPLOYEE', former.id],
      ['SHIFT_OVERLAP', close.id],
    ]);
    expect(w.conflicts[2]?.otherShiftId).toBe(early.id);
    expect(w.employees.map((e) => e.displayName)).toContain('Former cook');
    expect(w.unavailable).toHaveLength(1);
  });

  it('publishing with warnings needs the acknowledgement', async () => {
    const refused = await as(
      'manager',
      'POST',
      '/v1/shift-plan/weeks/2026-11-15/publish',
      {},
      'publish-1',
    );
    expect(refused.statusCode).toBe(409);
    expect(code(refused)).toBe('SHIFT_PLAN_CONFLICTS');
    expect(
      refused.json<{ error: { details: { conflicts: unknown[] } } }>().error.details.conflicts,
    ).toHaveLength(3);
    expect((await week('2026-11-15')).shifts.every((s) => s.state === 'DRAFT')).toBe(true);
    // Staff see nothing yet.
    const nothing = MyPlannedShiftsSchema.parse(
      (await as('cashier', 'GET', '/v1/shift-plan/mine')).json(),
    );
    expect(nothing.shifts).toEqual([]);
    // The refusal changed nothing, so the same key goes again with the acknowledgement.
    const published = await as(
      'manager',
      'POST',
      '/v1/shift-plan/weeks/2026-11-15/publish',
      { acknowledgeConflicts: true },
      'publish-1',
    );
    expect(published.statusCode).toBe(200);
    const w = ShiftPlanWeekSchema.parse(published.json());
    expect(w.shifts.every((s) => s.state === 'PUBLISHED')).toBe(true);
    expect(w).toMatchObject({ draftCount: 0, published: { byName: 'Manager' } });
  });

  it('publishes a week without warnings without the acknowledgement', async () => {
    await add(staff.manager.employeeId, '2026-11-12', '16:00', '22:00');
    const res = await as('manager', 'POST', '/v1/shift-plan/weeks/2026-11-12/publish', {});
    expect(res.statusCode).toBe(200);
    expect(ShiftPlanWeekSchema.parse(res.json()).weekStart).toBe('2026-11-08');
  });

  it('a change after publishing is saved, stays published and goes on the log', async () => {
    const w = await week('2026-11-15');
    const close = w.shifts.find((s) => s.date === '2026-11-20');
    if (close === undefined) throw new Error('no close');
    clock.set('2026-11-11T16:00:00Z');
    staff = await refreshLogins(app, staff);
    const changed = await as('manager', 'PUT', `/v1/shift-plan/shifts/${close.id}`, {
      employeeId: close.employeeId,
      date: close.date,
      start: '16:00',
      end: '23:30',
      role: 'Closer',
      expectedRevision: close.revision,
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({
      state: 'PUBLISHED',
      revision: 2,
      overnight: false,
      role: 'Closer',
    });
    const log = await db
      .selectFrom('shift_plan_edits')
      .selectAll()
      .where('subject_id', '=', close.id)
      .orderBy('created_at')
      .execute();
    expect(log.map((e) => e.action)).toEqual(['CREATE', 'CHANGE']);
    expect(log[1]).toMatchObject({
      subject: 'SHIFT',
      edited_by: staff.manager.employeeId,
      created_at: new Date('2026-11-11T16:00:00Z'),
      before: { start: '17:00', end: '01:00', role: null, state: 'PUBLISHED', revision: 1 },
      after: { start: '16:00', end: '23:30', role: 'Closer', state: 'PUBLISHED', revision: 2 },
    });
    // The same Save again carries the old revision: refused, nothing changes twice.
    const again = await as('manager', 'PUT', `/v1/shift-plan/shifts/${close.id}`, {
      employeeId: close.employeeId,
      date: close.date,
      start: '16:00',
      end: '23:30',
      expectedRevision: close.revision,
    });
    expect(again.statusCode).toBe(409);
    expect(code(again)).toBe('SHIFT_PLAN_CHANGED');
    // Moving it to another week is refused.
    const moved = await as('manager', 'PUT', `/v1/shift-plan/shifts/${close.id}`, {
      employeeId: close.employeeId,
      date: '2026-11-23',
      start: '16:00',
      end: '23:30',
      expectedRevision: 2,
    });
    expect(code(moved)).toBe('SHIFT_PLAN_OTHER_WEEK');
  });

  it('a published shift deleted later goes on the log and disappears for staff', async () => {
    const w = await week('2026-11-15');
    const early = w.shifts.find((s) => s.date === '2026-11-21');
    if (early === undefined) throw new Error('no early shift');
    expect(
      (
        await as(
          'manager',
          'DELETE',
          `/v1/shift-plan/shifts/${early.id}?expectedRevision=${String(early.revision)}`,
        )
      ).statusCode,
    ).toBe(204);
    const log = await db
      .selectFrom('shift_plan_edits')
      .select(['action', 'edited_by'])
      .where('subject_id', '=', early.id)
      .orderBy('created_at')
      .execute();
    expect(log.map((e) => e.action)).toEqual(['CREATE', 'DELETE']);
    expect((await week('2026-11-15')).shifts.map((s) => s.id)).not.toContain(early.id);
  });

  it('mine shows only the signed-in person’s own published shifts from today on', async () => {
    // A draft for the cashier, and a past published shift.
    await add(staff.cashier.employeeId, '2026-11-17', '10:00', '14:00');
    const past = await db
      .insertInto('planned_shifts')
      .values({
        id: systemIdGen.next(),
        location_id: location,
        employee_id: staff.cashier.employeeId,
        work_date: '2026-11-09',
        start_time: '10:00',
        end_time: '14:00',
        state: 'PUBLISHED',
        created_by: staff.manager.employeeId,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const mine = MyPlannedShiftsSchema.parse(
      (await as('cashier', 'GET', '/v1/shift-plan/mine')).json(),
    );
    expect(mine.from).toBe('2026-11-11');
    expect(mine.shifts.map((s) => [s.date, s.start, s.end])).toEqual([
      ['2026-11-16', '10:00', '16:00'],
      ['2026-11-18', '12:00', '18:00'],
      ['2026-11-20', '16:00', '23:30'],
    ]);
    expect(mine.shifts.map((s) => s.id)).not.toContain(past.id);
    const managers = MyPlannedShiftsSchema.parse(
      (await as('manager', 'GET', '/v1/shift-plan/mine')).json(),
    );
    expect(managers.shifts.map((s) => s.date)).toEqual(['2026-11-12']);
    // No way to ask for someone else's.
    expect(
      (await as('cashier', 'GET', `/v1/shift-plan/mine?employeeId=${staff.manager.employeeId}`))
        .statusCode,
    ).toBe(200);
    expect(
      MyPlannedShiftsSchema.parse(
        (
          await as('cashier', 'GET', `/v1/shift-plan/mine?employeeId=${staff.manager.employeeId}`)
        ).json(),
      ).shifts.map((s) => s.date),
    ).not.toContain('2026-11-12');
    expect((await app.inject({ method: 'GET', url: '/v1/shift-plan/mine' })).statusCode).toBe(401);
  });

  it('refuses a bad shift with a plain message', async () => {
    const same = await as('manager', 'POST', '/v1/shift-plan/shifts', {
      employeeId: staff.cashier.employeeId,
      date: '2026-11-16',
      start: '10:00',
      end: '10:00',
    });
    expect(same.statusCode).toBe(400);
    const nobody = await as('manager', 'POST', '/v1/shift-plan/shifts', {
      employeeId: systemIdGen.next(),
      date: '2026-11-16',
      start: '10:00',
      end: '12:00',
    });
    expect(nobody.statusCode).toBe(404);
    expect(code(nobody)).toBe('SHIFT_PLAN_EMPLOYEE_NOT_FOUND');
  });

  it('planned time never becomes payroll time: the time clock and labor report are unchanged', async () => {
    expect(await db.selectFrom('planned_shifts').select('id').execute()).not.toHaveLength(0);
    expect(await payrollViews()).toEqual(before);
    // And the time clock holds only the one worked shift.
    expect(await db.selectFrom('time_entries').select('id').execute()).toHaveLength(1);
  });
});
