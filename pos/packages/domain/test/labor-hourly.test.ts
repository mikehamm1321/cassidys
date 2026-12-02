import { describe, expect, it } from 'vitest';
import { CALIFORNIA_LABOR, type LaborPolicy, type Shift } from '../src/labor/rules';
import { laborByDay, type PayRate } from '../src/labor/cost';
import { laborSummary } from '../src/labor/rules';
import {
  daySlots,
  laborBySlot,
  laborRatios,
  overtimeWeek,
  plannedSpan,
  scheduleRows,
  slotTime,
} from '../src/time/labor-hourly';

/**
 * R3 labor depth: every figure below is worked out by hand. Watsonville, America/Los_Angeles:
 * PST (UTC−8) from Sunday 2026-11-01 at 2 AM; the workweek is Sunday 4 AM to Sunday 4 AM.
 */
const policy: LaborPolicy = { ...CALIFORNIA_LABOR, timeZone: 'America/Los_Angeles' };
let n = 0;
/** A shift from UTC instants; `meal` is [start, end] in UTC. */
const shift = (inAt: string, outAt: string | null, meal?: [string, string | null]): Shift => ({
  id: `s${String(++n)}`,
  clockIn: new Date(inAt),
  clockOut: outAt === null ? null : new Date(outAt),
  breaks:
    meal === undefined
      ? []
      : [
          {
            kind: 'MEAL',
            start: new Date(meal[0]),
            end: meal[1] === null ? null : new Date(meal[1]),
          },
        ],
});
const rate = (effectiveFrom: string, hourlyCents: number): PayRate => ({
  effectiveFrom,
  hourlyCents,
  createdAt: `${effectiveFrom}T00:00:00.000Z`,
});
const bySlot = (r: ReturnType<typeof laborBySlot>) =>
  Object.fromEntries(
    r.slots
      .filter((s) => s.workedMinutes > 0)
      .map((s) => [slotTime(s.start), [s.workedMinutes, s.laborCents, s.unpricedMinutes]]),
  );

describe('slots of the shop day', () => {
  it('runs from the 4 AM cutoff, wrapping past midnight', () => {
    const hours = daySlots('04:00', 60).map(slotTime);
    expect(hours).toHaveLength(24);
    expect(hours.slice(0, 2)).toEqual(['04:00', '05:00']);
    expect(hours.slice(-2)).toEqual(['02:00', '03:00']);
    const quarters = daySlots('04:00:00', 15).map(slotTime);
    expect(quarters).toHaveLength(96);
    expect(quarters.slice(0, 3)).toEqual(['04:00', '04:15', '04:30']);
    expect(quarters.at(-1)).toBe('03:45');
  });
});

describe('labor by slot', () => {
  it('splits a shift across midnight and the 4 AM cutoff into the two workdays', () => {
    // Friday 2026-11-13, 10 PM to Saturday 5 AM local (06:00Z to 13:00Z), $18.00/h.
    // Friday's workday: 10 PM to 4 AM = 6 h = $108.00, $18.00 in each of six hours.
    // Saturday's workday: 4 AM to 5 AM = 1 h = $18.00.
    const people = [
      {
        name: 'Ana',
        shifts: [shift('2026-11-14T06:00:00Z', '2026-11-14T13:00:00Z')],
        rates: [rate('2026-11-01', 1800)],
      },
    ];
    const friday = laborBySlot(
      people,
      policy,
      new Date('2026-11-20T00:00:00Z'),
      ['2026-11-13'],
      60,
    );
    expect(bySlot(friday)).toEqual({
      '22:00': [60, 1800, 0],
      '23:00': [60, 1800, 0],
      '00:00': [60, 1800, 0],
      '01:00': [60, 1800, 0],
      '02:00': [60, 1800, 0],
      '03:00': [60, 1800, 0],
    });
    expect(friday.days).toEqual([
      { workday: '2026-11-13', workedMinutes: 360, laborCents: 10_800, unpricedMinutes: 0 },
    ]);
    const both = laborBySlot(
      people,
      policy,
      new Date('2026-11-20T00:00:00Z'),
      ['2026-11-13', '2026-11-14'],
      60,
    );
    expect(bySlot(both)['04:00']).toEqual([60, 1800, 0]);
    expect(both.days.map((d) => [d.workday, d.workedMinutes, d.laborCents])).toEqual([
      ['2026-11-13', 360, 10_800],
      ['2026-11-14', 60, 1800],
    ]);
  });

  it('spreads the day’s pay pro rata, largest remainder, so slots add to the day', () => {
    // 9:50 to 10:20 AM (17:50Z to 18:20Z), $19.99/h: 30 min = 999.5 → $10.00.
    // By hour: 10 and 20 minutes → 333.3 and 666.7 → 333 and 667 (the larger remainder).
    const people = [
      {
        name: 'Ana',
        shifts: [shift('2026-11-10T17:50:00Z', '2026-11-10T18:20:00Z')],
        rates: [rate('2026-11-01', 1999)],
      },
    ];
    const now = new Date('2026-11-20T00:00:00Z');
    expect(bySlot(laborBySlot(people, policy, now, ['2026-11-10'], 60))).toEqual({
      '09:00': [10, 333, 0],
      '10:00': [20, 667, 0],
    });
    // By quarter-hour: 10, 15 and 5 minutes → 333.3, 500, 166.7 → 333, 500, 167.
    expect(bySlot(laborBySlot(people, policy, now, ['2026-11-10'], 15))).toEqual({
      '09:45': [10, 333, 0],
      '10:00': [15, 500, 0],
      '10:15': [5, 167, 0],
    });
  });

  it('places overtime in a week with a mid-week raise pro rata, and ties to the daily report', () => {
    // Ben: $20.00/h, $24.00/h from Wednesday 2026-11-11. Week of Sunday 2026-11-08.
    // Sun 9–5 (8 h), Mon 8–6 (10 h: 2 h daily overtime), Tue/Wed/Thu 9–5 (8 h each):
    // 40 regular hours by Thursday. Friday 9:20–1:00 (220 min) is all weekly overtime.
    const at = (date: string, h: number, m = 0) =>
      new Date(
        Date.UTC(
          Number(date.slice(0, 4)),
          Number(date.slice(5, 7)) - 1,
          Number(date.slice(8)),
          h + 8,
          m,
        ),
      ).toISOString();
    const shifts = [
      shift(at('2026-11-08', 9), at('2026-11-08', 17)),
      shift(at('2026-11-09', 8), at('2026-11-09', 18)),
      shift(at('2026-11-10', 9), at('2026-11-10', 17)),
      shift(at('2026-11-11', 9), at('2026-11-11', 17)),
      shift(at('2026-11-12', 9), at('2026-11-12', 17)),
      shift(at('2026-11-13', 9, 20), at('2026-11-13', 13)),
    ];
    const rates = [rate('2026-11-01', 2000), rate('2026-11-11', 2400)];
    const dates = [
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-14',
    ];
    const now = new Date('2026-11-20T00:00:00Z');
    const r = laborBySlot([{ name: 'Ben', shifts, rates }], policy, now, dates, 60);
    // Sun 8 × 20 = 160.00; Mon 8 × 20 + 2 × 30 = 220.00; Tue 160.00; Wed and Thu 8 × 24 =
    // 192.00; Fri 220 min × $36.00/h = 132.00.
    expect(r.days.map((d) => d.laborCents)).toEqual([
      16_000, 22_000, 16_000, 19_200, 19_200, 13_200, 0,
    ]);
    // Monday's 220.00 is spread evenly over its ten hours (22.00 each), overtime included.
    // Friday: 40 min at 9 AM = 24.00, then 36.00 in each of 10, 11 and 12.
    const friday = laborBySlot([{ name: 'Ben', shifts, rates }], policy, now, ['2026-11-13'], 60);
    expect(bySlot(friday)).toEqual({
      '09:00': [40, 2400, 0],
      '10:00': [60, 3600, 0],
      '11:00': [60, 3600, 0],
      '12:00': [60, 3600, 0],
    });
    const monday = laborBySlot([{ name: 'Ben', shifts, rates }], policy, now, ['2026-11-09'], 60);
    expect(Object.values(bySlot(monday))).toEqual(Array.from({ length: 10 }, () => [60, 2200, 0]));
    // The whole range: slots add to the daily report's figures, to the cent.
    const daily = laborByDay(
      [{ name: 'Ben', days: laborSummary(shifts, policy, now).days, rates }],
      dates,
    );
    expect(r.slots.reduce((s, x) => s + x.laborCents, 0)).toBe(105_600);
    expect(daily.reduce((s, d) => s + d.payCents, 0)).toBe(105_600);
    expect(r.slots.reduce((s, x) => s + x.workedMinutes, 0)).toBe(2740);
    expect(r.days.map((d) => d.laborCents)).toEqual(daily.map((d) => d.payCents));
  });

  it('counts hours with no pay rate apart and names the person', () => {
    const r = laborBySlot(
      [
        {
          name: 'Cara',
          shifts: [shift('2026-11-10T18:00:00Z', '2026-11-10T19:30:00Z')],
          rates: [],
        },
      ],
      policy,
      new Date('2026-11-20T00:00:00Z'),
      ['2026-11-10'],
      60,
    );
    expect(bySlot(r)).toEqual({ '10:00': [60, 0, 60], '11:00': [30, 0, 30] });
    expect(r.missingRates).toEqual(['Cara']);
  });

  it('leaves the meal out and counts an open shift to now', () => {
    // 10 AM to now (1:30 PM), meal 12:00–12:30: 3 h worked.
    const r = laborBySlot(
      [
        {
          name: 'Ana',
          shifts: [
            shift('2026-11-10T18:00:00Z', null, ['2026-11-10T20:00:00Z', '2026-11-10T20:30:00Z']),
          ],
          rates: [rate('2026-11-01', 1800)],
        },
      ],
      policy,
      new Date('2026-11-10T21:30:00Z'),
      ['2026-11-10'],
      60,
    );
    expect(bySlot(r)).toEqual({
      '10:00': [60, 1800, 0],
      '11:00': [60, 1800, 0],
      '12:00': [30, 900, 0],
      '13:00': [30, 900, 0],
    });
  });

  it('puts both passes of the fall-back hour in the 1 AM slot', () => {
    // Saturday night 2026-10-31: 12:30 AM PDT (07:30Z) to 2:30 AM PST (10:30Z) = 3 h, all on
    // the business day of Oct 31. $20.00/h = $60.00.
    const r = laborBySlot(
      [
        {
          name: 'Ana',
          shifts: [shift('2026-11-01T07:30:00Z', '2026-11-01T10:30:00Z')],
          rates: [rate('2026-10-01', 2000)],
        },
      ],
      policy,
      new Date('2026-11-20T00:00:00Z'),
      ['2026-10-31'],
      60,
    );
    expect(bySlot(r)).toEqual({
      '00:00': [30, 1000, 0],
      '01:00': [120, 4000, 0],
      '02:00': [30, 1000, 0],
    });
  });
});

describe('labor ratios', () => {
  it('rounds half up and leaves a ratio null when its denominator is 0, never 0', () => {
    // 90 min, $27.00 labor, $100.00 net, 4 orders: 27 %, 66.666… → $66.67 per labor hour,
    // 2.666… → 2.67 orders per labor hour, $6.75 per order.
    expect(
      laborRatios({ workedMinutes: 90, laborCents: 2700, netSalesCents: 10_000, orders: 4 }),
    ).toEqual({
      laborBps: 2700,
      salesPerLaborHourCents: 6667,
      ordersPerLaborHourHundredths: 267,
      laborCentsPerOrder: 675,
    });
    // Labor and no sales: no labor % and no cost per order; per labor hour is a real 0.
    expect(
      laborRatios({ workedMinutes: 90, laborCents: 3000, netSalesCents: 0, orders: 0 }),
    ).toEqual({
      laborBps: null,
      salesPerLaborHourCents: 0,
      ordersPerLaborHourHundredths: 0,
      laborCentsPerOrder: null,
    });
    // Sales and nobody on the clock: nothing per labor hour.
    expect(
      laborRatios({ workedMinutes: 0, laborCents: 0, netSalesCents: 5000, orders: 2 }),
    ).toEqual({
      laborBps: 0,
      salesPerLaborHourCents: null,
      ordersPerLaborHourHundredths: null,
      laborCentsPerOrder: 0,
    });
  });
});

describe('planned against worked', () => {
  it('measures a planned shift in real time and splits it at the cutoff', () => {
    // Saturday 2026-11-14 10 PM to 5 AM: 7 h.
    const s = plannedSpan({ date: '2026-11-14', start: '22:00', end: '05:00' }, policy.timeZone);
    expect(new Date(s.start).toISOString()).toBe('2026-11-15T06:00:00.000Z');
    expect((s.end - s.start) / 60_000).toBe(420);
    // The fall-back night (clocks go back at 2 AM): 5 PM PDT to 3 AM PST is 11 real hours.
    const fallBack = plannedSpan(
      { date: '2026-10-31', start: '17:00', end: '03:00' },
      policy.timeZone,
    );
    expect((fallBack.end - fallBack.start) / 60_000).toBe(660);
  });

  it('marks planned and worked, unplanned, not clocked in and upcoming', () => {
    const now = new Date('2026-11-16T20:00:00Z'); // Monday noon
    const rows = scheduleRows(
      [
        {
          // Planned Fri 5 PM–1 AM (480). Clocked 5:05 PM–1 AM with a 30-minute meal: 445.
          id: '00000000-0000-4000-8000-000000000001',
          displayName: 'Ana',
          shifts: [
            shift('2026-11-14T01:05:00Z', '2026-11-14T09:00:00Z', [
              '2026-11-14T04:00:00Z',
              '2026-11-14T04:30:00Z',
            ]),
          ],
          planned: [{ date: '2026-11-13', start: '17:00', end: '01:00' }],
        },
        {
          // Planned Sat 10 PM–5 AM and never came: 360 on Saturday, 60 on Sunday.
          id: '00000000-0000-4000-8000-000000000002',
          displayName: 'Ben',
          shifts: [],
          planned: [{ date: '2026-11-14', start: '22:00', end: '05:00' }],
        },
        {
          // Worked Sat 10 AM–2 PM with nothing planned.
          id: '00000000-0000-4000-8000-000000000003',
          displayName: 'Cara',
          shifts: [shift('2026-11-14T18:00:00Z', '2026-11-14T22:00:00Z')],
          planned: [],
        },
        {
          // Planned Monday 5–9 PM; it is noon.
          id: '00000000-0000-4000-8000-000000000004',
          displayName: 'Dan',
          shifts: [],
          planned: [{ date: '2026-11-16', start: '17:00', end: '21:00' }],
        },
      ],
      policy,
      now,
      ['2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16'],
    );
    expect(
      rows.map((r) => [
        r.date,
        r.employee.displayName,
        r.plannedMinutes,
        r.workedMinutes,
        r.differenceMinutes,
        r.status,
      ]),
    ).toEqual([
      ['2026-11-13', 'Ana', 480, 445, -35, 'PLANNED_AND_WORKED'],
      ['2026-11-14', 'Ben', 360, 0, -360, 'NOT_CLOCKED_IN'],
      ['2026-11-14', 'Cara', 0, 240, 240, 'UNPLANNED'],
      ['2026-11-15', 'Ben', 60, 0, -60, 'NOT_CLOCKED_IN'],
      ['2026-11-16', 'Dan', 240, 0, -240, 'UPCOMING'],
    ]);
  });
});

describe('this week’s overtime', () => {
  const at = (date: string, h: number) =>
    new Date(
      Date.UTC(
        Number(date.slice(0, 4)),
        Number(date.slice(5, 7)) - 1,
        Number(date.slice(8)),
        h + 8,
      ),
    ).toISOString();
  const now = new Date(at('2026-11-12', 12)); // Thursday noon

  it('projects the plan’s remaining shifts on top of the hours so far', () => {
    // Ana: Sun–Wed 8 AM–5 PM (9 h: 8 regular + 1 overtime each), clocked in Thursday at 8.
    const shifts = [
      ...['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'].map((d) =>
        shift(at(d, 8), at(d, 17)),
      ),
      shift(at('2026-11-12', 8), null),
    ];
    const planned = [
      { date: '2026-11-12', start: '08:00', end: '17:00' }, // under way: noon to 5 = 300
      { date: '2026-11-13', start: '08:00', end: '17:00' }, // 540
      { date: '2026-11-14', start: '10:00', end: '14:00' }, // 240, her seventh day
    ];
    const w = overtimeWeek(shifts, planned, policy, now, '2026-11-08');
    expect(w.clockedIn).toBe(true);
    // So far: 4 × 540 + 240 = 2400; regular 4 × 480 + 240 = 2160; overtime 4 × 60.
    expect(w.soFar).toEqual({
      workedMinutes: 2400,
      regularMinutes: 2160,
      overtimeMinutes: 240,
      doubleTimeMinutes: 0,
    });
    expect(w.plannedRemainingMinutes).toBe(1080);
    // Projected: Thu 540 (480 + 60 daily); Fri 540, the 40 regular hours used up so its 480
    // turn weekly overtime (+ 60 daily); Sat the seventh day, all 240 overtime.
    expect(w.projected).toEqual({
      workedMinutes: 3480,
      regularMinutes: 2400,
      overtimeMinutes: 240 + 60 + 540 + 240,
      doubleTimeMinutes: 0,
    });
  });

  it('does not project the rest of a shift someone already left', () => {
    // Bo: planned Thu 8–5 but clocked 8–11 and left; planned Fri 9–1.
    const w = overtimeWeek(
      [shift(at('2026-11-12', 8), at('2026-11-12', 11))],
      [
        { date: '2026-11-12', start: '08:00', end: '17:00' },
        { date: '2026-11-13', start: '09:00', end: '13:00' },
      ],
      policy,
      now,
      '2026-11-08',
    );
    expect(w.clockedIn).toBe(false);
    expect(w.soFar.workedMinutes).toBe(180);
    expect(w.plannedRemainingMinutes).toBe(240);
    expect(w.projected).toEqual({
      workedMinutes: 420,
      regularMinutes: 420,
      overtimeMinutes: 0,
      doubleTimeMinutes: 0,
    });
  });

  it('counts overlapping planned shifts once and leaves next week’s part out', () => {
    // Two overlapping plans Fri 5–9 PM and 7–11 PM: 5–11 PM = 360. A Saturday plan 11 PM to
    // 5 AM Sunday: 5 h before the week ends at Sunday 4 AM, 1 h in the next week.
    const w = overtimeWeek(
      [],
      [
        { date: '2026-11-13', start: '17:00', end: '21:00' },
        { date: '2026-11-13', start: '19:00', end: '23:00' },
        { date: '2026-11-14', start: '23:00', end: '05:00' },
      ],
      policy,
      now,
      '2026-11-08',
    );
    expect(w.plannedRemainingMinutes).toBe(360 + 300);
    expect(w.projected.workedMinutes).toBe(660);
  });
});
