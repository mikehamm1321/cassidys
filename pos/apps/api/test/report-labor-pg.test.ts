import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  LaborHourlyReportSchema,
  LaborOvertimeReportSchema,
  LaborReportSchema,
  LaborScheduleReportSchema,
  TimeEditsReportSchema,
  type OrderSnapshot,
  type TimeShift,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  CASSIDYS_SPECIALTY,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * R3 labor depth through the API. Watsonville (PST, UTC−8 all month), the workday from
 * 4 AM, the workweek from Sunday 2026-11-08. Every figure is worked out by hand.
 *
 * - Cashier: $18.00/h, raised to $24.00/h from Thursday the 12th. Sun–Wed 10–6:30 with a
 *   30-minute meal (8 h each, 1920 regular minutes); Thursday 10–8:30 with the meal (10 h:
 *   8 regular, 2 daily overtime), which uses up the 40 regular hours; Friday 9 PM to
 *   Saturday 5 AM (7 h on Friday's workday, 1 h on Saturday's), all weekly overtime at $36/h.
 * - Manager: $20.00/h, Friday 4–8 PM.
 * - Friday's sales: two Large Combinations sent at 5:30 PM, one sent at 11:10 PM.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('labor depth reports (R3)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-13T20:00:00Z');
  const location = systemIdGen.next();
  const large = CASSIDYS_SPECIALTY.large; // 34.29
  let n = 0;
  type Who = 'owner' | 'manager' | 'cashier';
  const as = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, 'idempotency-key': `r3-${String(++n)}` },
      ...(payload === undefined ? {} : { payload }),
    });
  const ok = async (who: Who, url: string): Promise<unknown> => {
    const res = await as(who, 'GET', url);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  /** A PST wall-clock time as an ISO instant. */
  const pst = (date: string, h: number, m = 0) => {
    const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(y, mo - 1, d, h + 8, m)).toISOString();
  };
  const at = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
  };
  const sell = async (quantity: number) => {
    const created = await as('manager', 'POST', '/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'pizza_combination', variantId: 'large', quantity, modifiers: [] }],
        couponCodes: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const o = created.json<OrderSnapshot>();
    const sent = await as('manager', 'POST', `/v1/orders/${o.id}/submit`, {
      expectedRevision: o.revision,
    });
    expect(sent.statusCode, sent.body).toBe(200);
  };
  const addShift = async (
    employeeId: string,
    clockInAt: string,
    clockOutAt: string,
    breaks: object[] = [],
    reason = 'Entered from the paper sheet',
  ): Promise<TimeShift> => {
    const res = await as('manager', 'POST', '/v1/time-clock/shifts', {
      employeeId,
      clockInAt,
      clockOutAt,
      breaks,
      reason,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<TimeShift>();
  };
  const plan = async (employeeId: string, date: string, start: string, end: string) => {
    const res = await as('manager', 'POST', '/v1/shift-plan/shifts', {
      employeeId,
      date,
      start,
      end,
    });
    expect(res.statusCode, res.body).toBe(201);
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_labor_detail'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'labor_detail_api',
        name: 'Labor detail API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'labor_detail_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Friday's sales, sent at 5:30 PM and 11:10 PM (both Friday's business day).
    await at(pst('2026-11-13', 17, 30));
    await sell(2);
    await at(pst('2026-11-13', 23, 10));
    await sell(1);

    // Sunday noon after the week: rates, shifts and the plan.
    await at(pst('2026-11-15', 12));
    const cashier = staff.cashier.employeeId;
    const rate = async (id: string, hourlyCents: number, effectiveFrom: string) => {
      const res = await as('owner', 'POST', `/v1/staff/${id}/pay-rates`, {
        hourlyCents,
        effectiveFrom,
        reason: 'Fixture',
      });
      expect(res.statusCode, res.body).toBe(201);
    };
    await rate(cashier, 1800, '2026-11-01');
    await rate(cashier, 2400, '2026-11-12');
    await rate(staff.manager.employeeId, 2000, '2026-11-01');
    const meal = (date: string) => [
      { kind: 'MEAL', startAt: pst(date, 13), endAt: pst(date, 13, 30) },
    ];
    for (const date of ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'])
      await addShift(cashier, pst(date, 10), pst(date, 18, 30), meal(date));
    await addShift(cashier, pst('2026-11-12', 10), pst('2026-11-12', 20, 30), meal('2026-11-12'));
    await addShift(cashier, pst('2026-11-13', 21), pst('2026-11-14', 5));
    await addShift(staff.manager.employeeId, pst('2026-11-13', 16), pst('2026-11-13', 20));

    // The published plan: the cashier Thursday 10–6:30 and Friday 9 PM–5 AM, the owner Friday
    // 5–9 PM (never came); next week the cashier Monday and Tuesday 10–6.
    await plan(cashier, '2026-11-12', '10:00', '18:30');
    await plan(cashier, '2026-11-13', '21:00', '05:00');
    await plan(staff.owner.employeeId, '2026-11-13', '17:00', '21:00');
    await plan(cashier, '2026-11-16', '10:00', '18:00');
    await plan(cashier, '2026-11-17', '10:00', '18:00');
    for (const date of ['2026-11-12', '2026-11-16'])
      expect(
        (
          await as('manager', 'POST', `/v1/shift-plan/weeks/${date}/publish`, {
            acknowledgeConflicts: true,
          })
        ).statusCode,
      ).toBe(200);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('shows Friday by hour: across midnight to the 4 AM cutoff, an hour with no sales', async () => {
    const r = LaborHourlyReportSchema.parse(
      await ok('owner', '/v1/reports/labor/hourly?from=2026-11-13&to=2026-11-13'),
    );
    expect(r.stepMinutes).toBe(60);
    expect(r.laborTargetBps).toBe(2600); // no setting: Q-129's 26 %
    const row = (start: string) => r.slots.find((s) => s.start === start);
    // 4 PM: the manager's first hour, $20.00, and nothing sold: no labor %, no cost per order.
    expect(row('16:00')).toMatchObject({
      workedMinutes: 60,
      laborCents: 2000,
      netSalesCents: 0,
      orders: 0,
      laborBps: null,
      laborCentsPerOrder: null,
      salesPerLaborHourCents: 0,
      ordersPerLaborHourHundredths: 0,
    });
    // 5 PM: $20.00 against 2 × 34.29 = 68.58: 29.16 %.
    expect(row('17:00')).toMatchObject({
      workedMinutes: 60,
      laborCents: 2000,
      netSalesCents: 2 * large,
      orders: 1,
      laborBps: 2916,
      salesPerLaborHourCents: 6858,
      ordersPerLaborHourHundredths: 100,
      laborCentsPerOrder: 2000,
    });
    // The cashier's Friday workday, 9 PM to 4 AM: 7 h of weekly overtime at $36.00 = $252.00,
    // $36.00 in each hour. 11 PM also has the 34.29 order: 3600 / 3429 = 104.99 %.
    for (const h of ['21:00', '22:00', '00:00', '01:00', '02:00', '03:00'])
      expect(row(h)).toMatchObject({ workedMinutes: 60, laborCents: 3600, orders: 0 });
    expect(row('23:00')).toMatchObject({
      workedMinutes: 60,
      laborCents: 3600,
      netSalesCents: large,
      orders: 1,
      laborBps: 10_499,
    });
    // Saturday's 4 AM hour is another business day.
    expect(row('04:00')).toMatchObject({ workedMinutes: 0, laborCents: 0 });
    // 660 min; 252.00 + 80.00 = 332.00; net 102.87 over 2 orders: 322.74 %; 102.87 × 60 /
    // 660 = 9.352 → $9.35 a labor hour; 0.18 orders a labor hour; $166.00 an order.
    expect(r.totals).toEqual({
      workedMinutes: 660,
      laborCents: 33_200,
      unpricedMinutes: 0,
      netSalesCents: 3 * large,
      orders: 2,
      laborBps: 32_274,
      salesPerLaborHourCents: 935,
      ordersPerLaborHourHundredths: 18,
      laborCentsPerOrder: 16_600,
    });
  });

  it('adds up to the daily labor report to the cent, for a day and the whole week', async () => {
    for (const [from, to, worked, labor] of [
      ['2026-11-13', '2026-11-13', 660, 33_200],
      // Cashier: 4 × 144.00 + Thursday (8 × 24 + 2 × 36 = 264.00) + 252.00 + Saturday's
      // hour 36.00 = 1,128.00; manager 80.00. Minutes: 4 × 480 + 600 + 420 + 60 + 240.
      ['2026-11-08', '2026-11-14', 3240, 120_800],
    ] as const) {
      const daily = LaborReportSchema.parse(
        await ok('owner', `/v1/reports/labor?from=${from}&to=${to}`),
      );
      for (const step of ['60', '15']) {
        const hourly = LaborHourlyReportSchema.parse(
          await ok('owner', `/v1/reports/labor/hourly?from=${from}&to=${to}&step=${step}`),
        );
        expect(hourly.totals).toMatchObject({
          workedMinutes: daily.totals.workedMinutes,
          laborCents: daily.totals.laborCents,
          netSalesCents: daily.totals.netSalesCents,
          laborBps: daily.totals.laborBps,
          unpricedMinutes: daily.totals.unpricedMinutes,
        });
        expect(hourly.totals.workedMinutes).toBe(worked);
        expect(hourly.totals.laborCents).toBe(labor);
        expect(hourly.slots).toHaveLength(step === '60' ? 24 : 96);
      }
    }
  });

  it('offers the hourly table as CSV, with the totals and the target', async () => {
    const res = await as(
      'owner',
      'GET',
      '/v1/reports/labor/hourly/slots.csv?from=2026-11-13&to=2026-11-13',
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(
      'labor-hourly-slots-2026-11-13-to-2026-11-13-60min.csv',
    );
    const lines = res.body.split('\r\n');
    expect(lines[0]).toBe(
      'Time,Worked hours,Labor,Hours with no pay rate,Net sales,Orders,Labor %,Sales per labor hour,Orders per labor hour,Labor per order',
    );
    expect(lines[1]).toBe('04:00 to 05:00,0.00,0.00,0.00,0.00,0,,,,');
    expect(lines).toContain('16:00 to 17:00,1.00,20.00,0.00,0.00,0,,0.00,0.00,');
    expect(lines).toContain('17:00 to 18:00,1.00,20.00,0.00,68.58,1,29.16,68.58,1.00,20.00');
    expect(lines).toContain('Total,11.00,332.00,0.00,102.87,2,322.74,9.35,0.18,166.00');
    expect(lines).toContain('Labor target %,26.00');
    expect(
      (await as('owner', 'GET', '/v1/reports/labor/hourly/other.csv?from=2026-11-13&to=2026-11-13'))
        .statusCode,
    ).toBe(404);
  });

  it('keeps labor dollars the owner’s: a manager and a cashier are refused (Q-45)', async () => {
    for (const who of ['manager', 'cashier'] as const)
      for (const url of [
        '/v1/reports/labor/hourly?from=2026-11-13&to=2026-11-13',
        '/v1/reports/labor/hourly/slots.csv?from=2026-11-13&to=2026-11-13',
      ])
        expect((await as(who, 'GET', url)).statusCode).toBe(403);
  });

  it('refuses a cashier every labor report, and checks the dates', async () => {
    for (const url of [
      '/v1/reports/labor/schedule?from=2026-11-13&to=2026-11-14',
      '/v1/reports/labor/schedule/people.csv?from=2026-11-13&to=2026-11-14',
      '/v1/reports/labor/overtime?week=2026-11-10',
      '/v1/reports/labor/overtime/people.csv?week=2026-11-10',
      '/v1/reports/time-edits?from=2026-11-15&to=2026-11-15',
      '/v1/reports/time-edits/edits.csv?from=2026-11-15&to=2026-11-15',
    ])
      expect((await as('cashier', 'GET', url)).statusCode).toBe(403);
    // More than 62 days, or backwards, is a 400.
    for (const url of [
      '/v1/reports/labor/hourly?from=2026-09-01&to=2026-11-13',
      '/v1/reports/labor/hourly?from=2026-11-13&to=2026-11-12',
      '/v1/reports/labor/hourly?from=2026-11-13&to=2026-11-13&step=30',
    ])
      expect((await as('owner', 'GET', url)).statusCode).toBe(400);
    expect(
      (await as('manager', 'GET', '/v1/reports/labor/schedule?from=2026-09-01&to=2026-11-13'))
        .statusCode,
    ).toBe(400);
  });

  it('shows managers planned against clocked minutes, in minutes only', async () => {
    const r = LaborScheduleReportSchema.parse(
      await ok('manager', '/v1/reports/labor/schedule?from=2026-11-12&to=2026-11-14'),
    );
    expect(JSON.stringify(r)).not.toMatch(/cents|Cents|Bps/);
    expect(
      r.rows.map((x) => [
        x.date,
        x.employee.displayName,
        x.plannedMinutes,
        x.workedMinutes,
        x.differenceMinutes,
        x.status,
      ]),
    ).toEqual([
      // Planned 10–6:30 (510), worked 10 h (600).
      ['2026-11-12', 'Cashier', 510, 600, 90, 'PLANNED_AND_WORKED'],
      ['2026-11-13', 'Cashier', 420, 420, 0, 'PLANNED_AND_WORKED'],
      ['2026-11-13', 'Manager', 0, 240, 240, 'UNPLANNED'],
      ['2026-11-13', 'Owner', 240, 0, -240, 'NOT_CLOCKED_IN'],
      ['2026-11-14', 'Cashier', 60, 60, 0, 'PLANNED_AND_WORKED'],
    ]);
    expect(r.totals).toEqual({
      plannedMinutes: 1230,
      workedMinutes: 1320,
      differenceMinutes: 90,
      unplanned: 1,
      notClockedIn: 1,
    });
    const csv = await as(
      'manager',
      'GET',
      '/v1/reports/labor/schedule/people.csv?from=2026-11-12&to=2026-11-14',
    );
    expect(csv.statusCode).toBe(200);
    expect(csv.body.split('\r\n')).toContain(
      '2026-11-13,Owner,4.00,0.00,-4.00,"Planned, did not clock in"',
    );
    const days = await as(
      'manager',
      'GET',
      '/v1/reports/labor/schedule/days.csv?from=2026-11-12&to=2026-11-14',
    );
    expect(days.body.split('\r\n')).toContain('Total,20.50,22.00,1.50');
  });

  it('shows the week’s overtime so far and projected from the plan, in hours only', async () => {
    const past = LaborOvertimeReportSchema.parse(
      await ok('manager', '/v1/reports/labor/overtime?week=2026-11-10'),
    );
    expect([past.weekStart, past.weekEnd]).toEqual(['2026-11-08', '2026-11-14']);
    const cashier = past.people.find((p) => p.employee.id === staff.cashier.employeeId);
    // A finished week: so far is the whole week; nothing left to plan.
    // Regular 1920 + 480; overtime 120 (Thursday) + 420 + 60 (weekly).
    const week = {
      workedMinutes: 3000,
      regularMinutes: 2400,
      overtimeMinutes: 600,
      doubleTimeMinutes: 0,
    };
    expect(cashier).toMatchObject({
      clockedIn: false,
      soFar: week,
      plannedRemainingMinutes: 0,
      projected: week,
    });
    // Next week, as of Sunday noon: nothing worked yet, Monday and Tuesday planned 8 h each.
    const next = LaborOvertimeReportSchema.parse(
      await ok('manager', '/v1/reports/labor/overtime?week=2026-11-15'),
    );
    expect(next.people.find((p) => p.employee.id === staff.cashier.employeeId)).toMatchObject({
      soFar: { workedMinutes: 0, regularMinutes: 0, overtimeMinutes: 0, doubleTimeMinutes: 0 },
      plannedRemainingMinutes: 960,
      projected: {
        workedMinutes: 960,
        regularMinutes: 960,
        overtimeMinutes: 0,
        doubleTimeMinutes: 0,
      },
    });
    expect(JSON.stringify(next)).not.toMatch(/cents|Cents|Bps/);
    const csv = await as('manager', 'GET', '/v1/reports/labor/overtime/people.csv?week=2026-11-10');
    expect(csv.statusCode).toBe(200);
    expect(csv.body.split('\r\n')).toContain(
      'Cashier,No,50.00,40.00,10.00,0.00,0.00,50.00,40.00,10.00,0.00',
    );
  });

  it('lists the time-punch edits with who, before, after and why', async () => {
    // A fix: the owner's forgotten Monday shift is added, then corrected (both on Sunday).
    const added = await addShift(
      staff.owner.employeeId,
      pst('2026-11-02', 10),
      pst('2026-11-02', 12),
      [],
      'Forgot to punch',
    );
    const fixed = await as('manager', 'PUT', `/v1/time-clock/shifts/${added.id}`, {
      expectedRevision: added.revision,
      clockInAt: pst('2026-11-02', 10),
      clockOutAt: pst('2026-11-02', 13),
      breaks: [],
      reason: '=Stayed until 1',
    });
    expect(fixed.statusCode, fixed.body).toBe(200);

    const r = TimeEditsReportSchema.parse(
      await ok('manager', '/v1/reports/time-edits?from=2026-11-15&to=2026-11-15'),
    );
    // Seven shifts added in setup, plus the add and the fix: all saved Sunday the 15th.
    expect(r.edits).toHaveLength(9);
    const change = r.edits.find((e) => e.kind === 'CHANGED');
    expect(change).toMatchObject({
      status: 'APPROVED',
      shiftId: added.id,
      employee: { id: staff.owner.employeeId, displayName: 'Owner' },
      requestedBy: { id: staff.manager.employeeId, displayName: 'Manager' },
      approvedBy: { id: staff.manager.employeeId, displayName: 'Manager' },
      reason: '=Stayed until 1',
      before: { clockInAt: pst('2026-11-02', 10), clockOutAt: pst('2026-11-02', 12), breaks: [] },
      after: { clockInAt: pst('2026-11-02', 10), clockOutAt: pst('2026-11-02', 13), breaks: [] },
    });
    expect(r.edits.filter((e) => e.kind === 'ADDED' && e.before === null)).toHaveLength(8);
    // The day before has none.
    const none = TimeEditsReportSchema.parse(
      await ok('owner', '/v1/reports/time-edits?from=2026-11-14&to=2026-11-14'),
    );
    expect(none.edits).toEqual([]);

    const csv = await as(
      'manager',
      'GET',
      '/v1/reports/time-edits/edits.csv?from=2026-11-15&to=2026-11-15',
    );
    expect(csv.statusCode).toBe(200);
    // Shop times; the reason that looks like a formula is guarded.
    expect(csv.body.split('\r\n')).toContain(
      "2026-11-15 12:00,Approved,Shift changed,Owner,Manager,Manager,'=Stayed until 1,2026-11-02 10:00,2026-11-02 12:00,,2026-11-02 10:00,2026-11-02 13:00,",
    );
  });
});
