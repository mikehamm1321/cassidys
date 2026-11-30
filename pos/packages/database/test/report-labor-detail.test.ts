import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALIFORNIA_LABOR, systemIdGen, type LaborPolicy } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { LaborDetailStore, laborTargetBps } from '../src/reports/labor-detail';
import { ShiftPlanStore } from '../src/staff/shift-plan';
import { TimeClockStore } from '../src/staff/time-clock';
import {
  addEmployee,
  ITEMS,
  reportShop,
  writeOrder,
  type ReportShop,
} from './helpers/report-orders';

/**
 * R3 labor depth, against the database. Watsonville (America/Los_Angeles, PST = UTC−8 all
 * month); the workday runs from 4 AM; the workweek from Sunday. Every figure is worked out by
 * hand in the comments.
 *
 * Week of Sunday 2026-11-08:
 * - Ana ($18.00/h): Friday 10 PM to Saturday 5 AM (06:00Z–13:00Z on the 14th), added by the
 *   manager: 6 h on Friday's workday, 1 h on Saturday's.
 * - Ben ($20.00/h, $24.00/h from Wednesday the 11th): Sun 9–5, Mon 8–6 (2 h daily overtime),
 *   Tue/Wed/Thu 9–5, so his 40 regular hours are used up on Thursday; Friday 9:20 AM to 1 PM
 *   (220 min) is all weekly overtime at $36.00/h = $132.00.
 * - Cara (no pay rate): Friday, added as 10–11:30, then fixed to 10–12 with a rest break.
 * Friday's sales: $20.00 sent 10:05 AM, $30.00 sent 10:15 PM, $12.00 never marked sent, and a
 * cancelled $50.00 (not counted).
 *
 * Week of Sunday 2026-11-15, as of Wednesday the 18th at noon: Ben worked Sun–Tue 8–6 and is
 * clocked in since 8 AM Wednesday; the published plan has him Wed 8–6, Thu 8–6, Fri 8–2.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('labor detail reports (R3)', () => {
  let db: Db, store: LaborDetailStore, shop: ReportShop;
  const ana = systemIdGen.next(),
    ben = systemIdGen.next(),
    cara = systemIdGen.next(),
    dan = systemIdGen.next();
  const policy: LaborPolicy = { ...CALIFORNIA_LABOR, timeZone: 'America/Los_Angeles' };
  const later = new Date('2026-11-22T20:00:00Z');
  /** A local PST wall-clock time on a date, as an instant. */
  const pst = (date: string, h: number, m = 0) => {
    const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(y, mo - 1, d, h + 8, m));
  };
  const insertShift = async (inAt: Date, outAt: Date | null, who = ben) => {
    await db
      .insertInto('time_entries')
      .values({
        id: systemIdGen.next(),
        location_id: shop.locationId,
        employee_id: who,
        clock_in_at: inAt,
        clock_out_at: outAt,
        created_at: inAt,
        updated_at: inAt,
      })
      .execute();
  };
  const rate = async (employeeId: string, effectiveFrom: string, hourlyCents: number) => {
    await db
      .insertInto('employee_pay_rates')
      .values({
        id: systemIdGen.next(),
        location_id: shop.locationId,
        employee_id: employeeId,
        hourly_cents: hourlyCents,
        effective_from: effectiveFrom,
        set_by: shop.actor.employeeId,
        reason: 'Fixture',
        created_at: new Date('2026-10-01T00:00:00Z'),
      })
      .execute();
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_labor_detail'),
    });
    await resetAndMigrate(db);
    shop = await reportShop(db, { reportTargets: { laborTargetBps: 2800 } });
    store = new LaborDetailStore(db);
    for (const [id, name] of [
      [ana, 'Ana'],
      [ben, 'Ben'],
      [cara, 'Cara'],
      [dan, 'Dan'],
    ] as const)
      await addEmployee(db, shop.locationId, id, name, 'CASHIER');
    await rate(ana, '2026-11-01', 1800);
    await rate(ben, '2026-11-01', 2000);
    await rate(ben, '2026-11-11', 2400);

    // Ben's first week, straight into the table (no edits).
    for (const [date, from, to] of [
      ['2026-11-08', 9, 17],
      ['2026-11-09', 8, 18],
      ['2026-11-10', 9, 17],
      ['2026-11-11', 9, 17],
      ['2026-11-12', 9, 17],
    ] as const)
      await insertShift(pst(date, from), pst(date, to));
    await insertShift(pst('2026-11-13', 9, 20), pst('2026-11-13', 13));

    // Ana and Cara through the manager's add and fix, so the edit log has them.
    const clock = new TimeClockStore(db);
    const manager = shop.actor.employeeId;
    const newId = () => systemIdGen.next();
    await clock.addShift({
      locationId: shop.locationId,
      employeeId: ana,
      next: { clockInAt: pst('2026-11-13', 22), clockOutAt: pst('2026-11-14', 5), breaks: [] },
      editedBy: manager,
      reason: 'Forgot to punch',
      now: new Date('2026-11-20T00:00:00Z'),
      newId,
    });
    const caraShift = await clock.addShift({
      locationId: shop.locationId,
      employeeId: cara,
      next: { clockInAt: pst('2026-11-13', 10), clockOutAt: pst('2026-11-13', 11, 30), breaks: [] },
      editedBy: manager,
      reason: 'Paper timesheet',
      now: new Date('2026-11-20T00:05:00Z'),
      newId,
    });
    await clock.fixShift({
      locationId: shop.locationId,
      shiftId: caraShift.id,
      expectedRevision: caraShift.revision,
      next: {
        clockInAt: pst('2026-11-13', 10),
        clockOutAt: pst('2026-11-13', 12),
        breaks: [
          { kind: 'REST', startAt: pst('2026-11-13', 11), endAt: pst('2026-11-13', 11, 10) },
        ],
      },
      editedBy: manager,
      reason: 'Left at noon',
      now: new Date('2026-11-21T20:00:00Z'),
      newId,
    });

    // Friday's sales.
    const large = (cents: number) => [{ item: ITEMS.combination, cents }];
    await writeOrder(db, shop, {
      date: '2026-11-13',
      lines: large(2000),
      sentAt: pst('2026-11-13', 10, 5).toISOString(),
    });
    await writeOrder(db, shop, {
      date: '2026-11-13',
      lines: large(3000),
      sentAt: pst('2026-11-13', 22, 15).toISOString(),
    });
    await writeOrder(db, shop, { date: '2026-11-13', lines: large(1200) });
    await writeOrder(db, shop, {
      date: '2026-11-13',
      status: 'CANCELLED',
      lines: large(5000),
      sentAt: pst('2026-11-13', 10, 10).toISOString(),
    });

    // The plan for both weeks, published; then a draft that must not count.
    const plan = new ShiftPlanStore(db);
    const planned = async (employeeId: string, date: string, start: string, end: string) =>
      plan.createShift({
        locationId: shop.locationId,
        shift: { employeeId, date, start, end, role: null, note: null },
        editedBy: manager,
        now: later,
        newId,
      });
    await planned(ana, '2026-11-13', '22:00', '05:00');
    await planned(ben, '2026-11-13', '09:00', '13:00');
    await planned(dan, '2026-11-14', '17:00', '21:00');
    await planned(ben, '2026-11-18', '08:00', '18:00');
    await planned(ben, '2026-11-19', '08:00', '18:00');
    await planned(ben, '2026-11-20', '08:00', '14:00');
    for (const date of ['2026-11-13', '2026-11-18'])
      await plan.publishWeek({
        locationId: shop.locationId,
        date,
        acknowledgeConflicts: true,
        editedBy: manager,
        now: later,
        newId,
      });
    await planned(dan, '2026-11-13', '17:00', '21:00'); // a draft

    // Ben's second week: Sun–Tue 8–6, and clocked in Wednesday at 8.
    for (const date of ['2026-11-15', '2026-11-16', '2026-11-17'])
      await insertShift(pst(date, 8), pst(date, 18));
    await insertShift(pst('2026-11-18', 8), null);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('reads the labor target from the settings, 26 % by default (Q-129)', () => {
    expect(laborTargetBps({ reportTargets: { laborTargetBps: 2800 } })).toBe(2800);
    expect(laborTargetBps({})).toBe(2600);
    expect(laborTargetBps(null)).toBe(2600);
    expect(laborTargetBps({ reportTargets: { laborTargetBps: 26.5 } })).toBe(2600);
    expect(laborTargetBps({ reportTargets: { laborTargetBps: 10_001 } })).toBe(2600);
  });

  it('puts Friday’s labor and sales in their hours, across midnight and the cutoff', async () => {
    const r = await store.hourly(shop.locationId, {
      from: '2026-11-13',
      to: '2026-11-13',
      stepMinutes: 60,
      policy,
      now: later,
    });
    expect(r.laborTargetBps).toBe(2800);
    expect(r.slots).toHaveLength(24);
    expect(r.slots[0]?.start).toBe('04:00');
    const row = (start: string) => r.slots.find((s) => s.start === start);
    // 9 AM: Ben's 40 minutes at $36.00/h = $24.00, and no sales: no labor %, nothing per
    // order; per labor hour is a real 0.
    expect(row('09:00')).toEqual({
      start: '09:00',
      end: '10:00',
      workedMinutes: 40,
      laborCents: 2400,
      unpricedMinutes: 0,
      netSalesCents: 0,
      orders: 0,
      laborBps: null,
      salesPerLaborHourCents: 0,
      ordersPerLaborHourHundredths: 0,
      laborCentsPerOrder: null,
    });
    // 10 AM: Ben 60 min ($36.00) and Cara 60 min (no rate, so not costed); the $20.00 order.
    // 3600 / 2000 = 180 %; $20.00 over 2 labor hours = $10.00; 0.50 orders per labor hour.
    expect(row('10:00')).toMatchObject({
      workedMinutes: 120,
      laborCents: 3600,
      unpricedMinutes: 60,
      netSalesCents: 2000,
      orders: 1,
      laborBps: 18_000,
      salesPerLaborHourCents: 1000,
      ordersPerLaborHourHundredths: 50,
      laborCentsPerOrder: 3600,
    });
    expect(row('11:00')).toMatchObject({
      workedMinutes: 120,
      laborCents: 3600,
      unpricedMinutes: 60,
    });
    expect(row('12:00')).toMatchObject({ workedMinutes: 60, laborCents: 3600, orders: 0 });
    // 10 PM: Ana's first hour ($18.00) and the $30.00 order: 60 %.
    expect(row('22:00')).toMatchObject({
      workedMinutes: 60,
      laborCents: 1800,
      netSalesCents: 3000,
      orders: 1,
      laborBps: 6000,
      salesPerLaborHourCents: 3000,
      ordersPerLaborHourHundredths: 100,
      laborCentsPerOrder: 1800,
    });
    // After midnight, still Friday's business day, to the 4 AM cutoff.
    for (const h of ['23:00', '00:00', '01:00', '02:00', '03:00'])
      expect(row(h)).toMatchObject({ workedMinutes: 60, laborCents: 1800 });
    // 4 AM is Saturday's workday: not in this range.
    expect(row('04:00')).toMatchObject({ workedMinutes: 0, laborCents: 0 });
    // The $12.00 order never marked sent has no hour, but is in the totals.
    expect(r.untimed).toEqual({ orders: 1, netSalesCents: 1200 });
    // Totals: 40 + 120 + 120 + 60 + 6 × 60 = 700 min; Ben $132.00 + Ana $108.00 = $240.00;
    // net 20 + 30 + 12 = $62.00 over 3 orders. 24000 / 6200 = 387.10 %; 6200 × 60 / 700 =
    // 531.4 → $5.31; 3 × 6000 / 700 = 25.7 → 0.26; 24000 / 3 = $80.00.
    expect(r.totals).toEqual({
      workedMinutes: 700,
      laborCents: 24_000,
      unpricedMinutes: 120,
      netSalesCents: 6200,
      orders: 3,
      laborBps: 38_710,
      salesPerLaborHourCents: 531,
      ordersPerLaborHourHundredths: 26,
      laborCentsPerOrder: 8000,
    });
    expect(r.missingRates).toEqual(['Cara']);
    expect(r.openShifts).toEqual([]);
  });

  it('splits quarter-hours, and adds a whole week up', async () => {
    const q = await store.hourly(shop.locationId, {
      from: '2026-11-13',
      to: '2026-11-13',
      stepMinutes: 15,
      policy,
      now: later,
    });
    expect(q.slots).toHaveLength(96);
    const row = (start: string) => q.slots.find((s) => s.start === start);
    // Ben from 9:20: 10 minutes in 9:15 ($6.00), then 15 a quarter ($9.00).
    expect(row('09:15')).toMatchObject({ workedMinutes: 10, laborCents: 600 });
    expect(row('09:30')).toMatchObject({ workedMinutes: 15, laborCents: 900 });
    expect(row('10:00')).toMatchObject({ netSalesCents: 2000, orders: 1 });
    expect(row('22:15')).toMatchObject({ netSalesCents: 3000, orders: 1, laborCents: 450 });
    expect(q.totals.laborCents).toBe(24_000);

    // The whole week: Ben 160 + 220 + 160 + 192 + 192 + 132 = $1,056.00; Ana $108 + $18.
    const week = await store.hourly(shop.locationId, {
      from: '2026-11-08',
      to: '2026-11-14',
      stepMinutes: 60,
      policy,
      now: later,
    });
    expect(week.totals).toMatchObject({
      workedMinutes: 2740 + 420 + 120,
      laborCents: 105_600 + 12_600,
      unpricedMinutes: 120,
    });
    expect(week.slots.find((s) => s.start === '04:00')).toMatchObject({
      workedMinutes: 60,
      laborCents: 1800,
    });
  });

  it('puts planned against clocked minutes, published shifts only', async () => {
    const r = await store.schedule(shop.locationId, {
      from: '2026-11-13',
      to: '2026-11-14',
      policy,
      now: later,
    });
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
      // Ana's plan and shift both split at Saturday's 4 AM cutoff: 360 and 60.
      ['2026-11-13', 'Ana', 360, 360, 0, 'PLANNED_AND_WORKED'],
      // Planned 9–1 (240), clocked from 9:20 (220).
      ['2026-11-13', 'Ben', 240, 220, -20, 'PLANNED_AND_WORKED'],
      ['2026-11-13', 'Cara', 0, 120, 120, 'UNPLANNED'],
      // Dan's Friday shift is a draft: not here.
      ['2026-11-14', 'Ana', 60, 60, 0, 'PLANNED_AND_WORKED'],
      ['2026-11-14', 'Dan', 240, 0, -240, 'NOT_CLOCKED_IN'],
    ]);
    expect(r.days).toEqual([
      { date: '2026-11-13', plannedMinutes: 600, workedMinutes: 700, differenceMinutes: 100 },
      { date: '2026-11-14', plannedMinutes: 300, workedMinutes: 60, differenceMinutes: -240 },
    ]);
    expect(r.totals).toEqual({
      plannedMinutes: 900,
      workedMinutes: 760,
      differenceMinutes: -140,
      unplanned: 1,
      notClockedIn: 1,
    });
  });

  it('projects this week’s overtime from the hours so far and the plan still ahead', async () => {
    const r = await store.overtime(shop.locationId, {
      week: '2026-11-19',
      policy,
      now: pst('2026-11-18', 12),
    });
    expect([r.weekStart, r.weekEnd]).toEqual(['2026-11-15', '2026-11-21']);
    const benRow = r.people.find((p) => p.employee.id === ben);
    // So far: Sun–Tue 600 each (480 + 120 daily overtime), Wednesday 8 to noon 240.
    // Ahead: Wed noon–6 (360, he is clocked in), Thu 600, Fri 360 = 1320.
    // Projected: Wed and Thu 480 + 120 each, which uses up the 40 regular hours
    // (3 × 480 + 480 + 480 = 2400), so Friday's 360 is all weekly overtime.
    expect(benRow).toEqual({
      employee: { id: ben, displayName: 'Ben' },
      clockedIn: true,
      soFar: {
        workedMinutes: 2040,
        regularMinutes: 1680,
        overtimeMinutes: 360,
        doubleTimeMinutes: 0,
      },
      plannedRemainingMinutes: 1320,
      projected: {
        workedMinutes: 3360,
        regularMinutes: 2400,
        overtimeMinutes: 960,
        doubleTimeMinutes: 0,
      },
    });
    // Everyone active is listed, with nothing this week.
    expect(r.people.map((p) => p.employee.displayName)).toEqual([
      'Ana',
      'Ben',
      'Cara',
      'Dan',
      'Synthetic manager',
    ]);
    expect(r.totals.projected.overtimeMinutes).toBe(960);
    expect(r.totals.plannedRemainingMinutes).toBe(1320);
  });

  it('lists every time-punch edit with who, when, before, after and why, newest first', async () => {
    const r = await store.timeEdits(shop.locationId, {
      from: '2026-11-19',
      to: '2026-11-21',
      policy,
      now: later,
    });
    const manager = { id: shop.actor.employeeId, displayName: 'Synthetic manager' };
    expect(r.edits.map((e) => [e.employee.displayName, e.kind, e.status, e.reason, e.at])).toEqual([
      ['Cara', 'CHANGED', 'APPROVED', 'Left at noon', '2026-11-21T20:00:00.000Z'],
      ['Cara', 'ADDED', 'APPROVED', 'Paper timesheet', '2026-11-20T00:05:00.000Z'],
      ['Ana', 'ADDED', 'APPROVED', 'Forgot to punch', '2026-11-20T00:00:00.000Z'],
    ]);
    const [changed, added] = r.edits;
    expect(changed?.requestedBy).toEqual(manager);
    expect(changed?.approvedBy).toEqual(manager);
    expect(changed?.shiftId).toBe(added?.shiftId);
    expect(changed?.before).toEqual({
      clockInAt: '2026-11-13T18:00:00.000Z',
      clockOutAt: '2026-11-13T19:30:00.000Z',
      breaks: [],
    });
    expect(changed?.after).toEqual({
      clockInAt: '2026-11-13T18:00:00.000Z',
      clockOutAt: '2026-11-13T20:00:00.000Z',
      breaks: [
        { kind: 'REST', startAt: '2026-11-13T19:00:00.000Z', endAt: '2026-11-13T19:10:00.000Z' },
      ],
    });
    expect(added?.before).toBeNull();
    // By the business day it was saved: the 21st's edit alone (noon on the 21st), and the
    // 19th's two (4 PM and 4:05 PM on the 19th).
    const one = await store.timeEdits(shop.locationId, {
      from: '2026-11-21',
      to: '2026-11-21',
      policy,
      now: later,
    });
    expect(one.edits.map((e) => e.reason)).toEqual(['Left at noon']);
    const none = await store.timeEdits(shop.locationId, {
      from: '2026-11-20',
      to: '2026-11-20',
      policy,
      now: later,
    });
    expect(none.edits).toEqual([]);
  });

  it('counts a day worked with nothing published as unplanned', async () => {
    // Sunday the 8th: Ben 9–5, and no plan that week was published for him that day.
    const r = await store.schedule(shop.locationId, {
      from: '2026-11-08',
      to: '2026-11-08',
      policy,
      now: later,
    });
    expect(r.rows.map((x) => [x.employee.displayName, x.workedMinutes, x.status])).toEqual([
      ['Ben', 480, 'UNPLANNED'],
    ]);
  });
});
