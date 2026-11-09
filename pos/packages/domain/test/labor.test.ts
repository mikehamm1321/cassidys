import { describe, expect, it } from 'vitest';
import { CALIFORNIA_LABOR, laborSummary, zonedInstant, type Shift } from '../src/labor/rules';

/**
 * M9-T08a: time clock rules (California defaults, Q-25). Worked time, daily and weekly
 * overtime, the seventh day, and meal breaks: all flags for the manager and the payroll
 * provider, never a pay calculation. Times are Watsonville local (PDT/PST).
 */
const TZ = 'America/Los_Angeles';
const policy = { ...CALIFORNIA_LABOR, timeZone: TZ };
const at = (local: string) => zonedInstant(local.slice(0, 10), local.slice(11, 16), TZ);
let n = 0;
function shift(
  clockIn: string,
  clockOut: string | null,
  breaks: { kind: 'MEAL' | 'REST'; start: string; end: string | null }[] = [],
): Shift {
  return {
    id: `s${String(++n)}`,
    clockIn: at(clockIn),
    clockOut: clockOut === null ? null : at(clockOut),
    breaks: breaks.map((b) => ({
      kind: b.kind,
      start: at(b.start),
      end: b.end === null ? null : at(b.end),
    })),
  };
}
const NOW = at('2026-11-20 12:00');
const codes = (r: ReturnType<typeof laborSummary>) => r.flags.map((f) => f.code).sort();

describe('zonedInstant', () => {
  it('turns a local date and time into the instant, across daylight saving', () => {
    expect(zonedInstant('2026-11-09', '04:00', TZ).toISOString()).toBe('2026-11-09T12:00:00.000Z');
    expect(zonedInstant('2026-07-04', '04:00', TZ).toISOString()).toBe('2026-07-04T11:00:00.000Z');
    // The day clocks fall back (Nov 1, 2026): 4 AM is already standard time.
    expect(zonedInstant('2026-11-01', '04:00', TZ).toISOString()).toBe('2026-11-01T12:00:00.000Z');
  });
});

describe('worked time and daily overtime', () => {
  it('an 8-hour day with a 30-minute meal at 4 hours: all regular, nothing to flag', () => {
    const r = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:30', [
          { kind: 'MEAL', start: '2026-11-09 14:00', end: '2026-11-09 14:30' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(r.totals).toEqual({
      workedMinutes: 480,
      regularMinutes: 480,
      overtimeMinutes: 0,
      doubleTimeMinutes: 0,
    });
    expect(r.flags).toEqual([]);
  });

  it('rest breaks are paid: they count as worked time', () => {
    const r = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:30', [
          { kind: 'REST', start: '2026-11-09 12:00', end: '2026-11-09 12:10' },
          { kind: 'MEAL', start: '2026-11-09 14:00', end: '2026-11-09 14:30' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(r.totals.workedMinutes).toBe(480);
  });

  it('over 8 hours in a workday is overtime, over 12 is double time', () => {
    const r = laborSummary(
      [
        shift('2026-11-09 08:00', '2026-11-09 21:30', [
          { kind: 'MEAL', start: '2026-11-09 12:00', end: '2026-11-09 12:30' },
        ]),
      ],
      policy,
      NOW,
    );
    // 13 h worked: 8 regular, 4 overtime, 1 double time.
    expect(r.totals).toEqual({
      workedMinutes: 780,
      regularMinutes: 480,
      overtimeMinutes: 240,
      doubleTimeMinutes: 60,
    });
    expect(codes(r)).toEqual(['DAILY_DOUBLE_TIME', 'DAILY_OVERTIME', 'SECOND_MEAL_MISSING']);
  });

  it('a late shift is split at the 4 AM workday start, so it is not one long day', () => {
    // 6 PM to 5 AM with a meal: 10 h before 4 AM, 1 h after.
    const r = laborSummary(
      [
        shift('2026-11-09 18:00', '2026-11-10 05:30', [
          { kind: 'MEAL', start: '2026-11-09 22:00', end: '2026-11-09 22:30' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(r.days.map((d) => [d.workday, d.workedMinutes, d.overtimeMinutes])).toEqual([
      ['2026-11-09', 570, 90],
      ['2026-11-10', 90, 0],
    ]);
  });

  it('counts the real hour the clocks repeat on the night daylight saving ends', () => {
    // 10 PM Oct 31 to 3 AM Nov 1 is 6 real hours (1 AM happens twice).
    const r = laborSummary([shift('2026-10-31 22:00', '2026-11-01 03:00')], policy, NOW);
    expect(r.totals.workedMinutes).toBe(360);
  });
});

describe('the workweek', () => {
  const day = (date: string, hours: number) => {
    const out = new Date(at(`${date} 10:00`).getTime() + hours * 3_600_000 + 30 * 60_000);
    return {
      id: `d${date}`,
      clockIn: at(`${date} 10:00`),
      clockOut: out,
      breaks: [{ kind: 'MEAL' as const, start: at(`${date} 13:00`), end: at(`${date} 13:30`) }],
    };
  };

  it('regular hours past 40 in a workweek become overtime; daily overtime is not counted twice', () => {
    // Sunday to Friday, 8 h a day: 48 regular hours, the last 8 become weekly overtime.
    const six = [
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
    ];
    const r = laborSummary(
      six.map((d) => day(d, 8)),
      policy,
      NOW,
    );
    expect(r.totals).toEqual({
      workedMinutes: 2880,
      regularMinutes: 2400,
      overtimeMinutes: 480,
      doubleTimeMinutes: 0,
    });
    expect(codes(r)).toEqual(['WEEKLY_OVERTIME']);
    // Five 9-hour days: 5 h of daily overtime, 40 regular, no weekly overtime.
    const five = laborSummary(
      six.slice(0, 5).map((d) => day(d, 9)),
      policy,
      NOW,
    );
    expect(five.totals).toEqual({
      workedMinutes: 2700,
      regularMinutes: 2400,
      overtimeMinutes: 300,
      doubleTimeMinutes: 0,
    });
    expect(codes(five)).toEqual([
      'DAILY_OVERTIME',
      'DAILY_OVERTIME',
      'DAILY_OVERTIME',
      'DAILY_OVERTIME',
      'DAILY_OVERTIME',
    ]);
  });

  it('the seventh consecutive day of a workweek: the first 8 hours are overtime, beyond is double', () => {
    const week = [
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-14',
    ];
    const r = laborSummary(
      week.map((d, i) => day(d, i === 6 ? 9 : 5)),
      policy,
      NOW,
    );
    const seventh = r.days.at(-1);
    expect(seventh).toMatchObject({
      workday: '2026-11-14',
      regularMinutes: 0,
      overtimeMinutes: 480,
      doubleTimeMinutes: 60,
    });
    expect(codes(r)).toContain('SEVENTH_DAY');
    // Six days off-and-on (a day missed) is not a seventh day.
    const gap = laborSummary(
      week.filter((_, i) => i !== 3).map((d) => day(d, 5)),
      policy,
      NOW,
    );
    expect(codes(gap)).not.toContain('SEVENTH_DAY');
  });
});

describe('meal breaks', () => {
  it('no meal on a shift over 6 hours is flagged; up to 6 hours it is fine only with a waiver', () => {
    expect(
      codes(laborSummary([shift('2026-11-09 10:00', '2026-11-09 16:30')], policy, NOW)),
    ).toEqual(['MEAL_BREAK_MISSING']);
    expect(
      codes(laborSummary([shift('2026-11-09 10:00', '2026-11-09 15:30')], policy, NOW)),
    ).toEqual(['MEAL_BREAK_WAIVABLE']);
    // Exactly 5 hours needs no meal.
    expect(
      laborSummary([shift('2026-11-09 10:00', '2026-11-09 15:00')], policy, NOW).flags,
    ).toEqual([]);
  });

  it('a meal that starts after the fifth hour of work is late; under 30 minutes is short', () => {
    const late = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:30', [
          { kind: 'MEAL', start: '2026-11-09 15:30', end: '2026-11-09 16:00' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(late)).toEqual(['MEAL_BREAK_LATE']);
    const short = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:20', [
          { kind: 'MEAL', start: '2026-11-09 14:00', end: '2026-11-09 14:20' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(short)).toEqual(['MEAL_BREAK_SHORT']);
  });

  it('over 10 hours needs a second meal, waivable up to 12 hours when the first was taken', () => {
    const r = laborSummary(
      [
        shift('2026-11-09 08:00', '2026-11-09 19:30', [
          { kind: 'MEAL', start: '2026-11-09 12:00', end: '2026-11-09 12:30' },
        ]),
      ],
      policy,
      NOW,
    );
    // 11 h worked.
    expect(codes(r)).toEqual(['DAILY_OVERTIME', 'SECOND_MEAL_WAIVABLE']);
    const two = laborSummary(
      [
        shift('2026-11-09 08:00', '2026-11-09 20:00', [
          { kind: 'MEAL', start: '2026-11-09 12:00', end: '2026-11-09 12:30' },
          { kind: 'MEAL', start: '2026-11-09 17:00', end: '2026-11-09 17:30' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(two)).toEqual(['DAILY_OVERTIME']);
  });
});

describe('open shifts and breaks', () => {
  it('counts an open shift to now and flags it, and flags a break never ended', () => {
    const now = at('2026-11-09 14:00');
    const r = laborSummary(
      [shift('2026-11-09 10:00', null, [{ kind: 'REST', start: '2026-11-09 13:50', end: null }])],
      policy,
      now,
    );
    expect(r.totals.workedMinutes).toBe(240);
    expect(codes(r)).toEqual(['OPEN_BREAK', 'OPEN_SHIFT']);
  });

  it('refuses times that run backwards', () => {
    expect(() =>
      laborSummary([shift('2026-11-09 10:00', '2026-11-09 09:00')], policy, NOW),
    ).toThrow(/before/);
  });
});

/** Found by the independent review (M9-T08a); each case failed before the fix. */
describe('review findings', () => {
  const plus = (local: string, seconds: number) => new Date(at(local).getTime() + seconds * 1000);

  it('a meal never ended on a closed shift ends at clock-out (no crash) and is flagged', () => {
    const r = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:00', [
          { kind: 'MEAL', start: '2026-11-09 14:00', end: null },
        ]),
      ],
      policy,
      NOW,
    );
    expect(r.totals.workedMinutes).toBe(240);
    expect(codes(r)).toEqual(['OPEN_BREAK']);
    // It lasts until clock-out, no longer: 15 minutes before clock-out is a short meal.
    const tail = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 18:00', [
          { kind: 'MEAL', start: '2026-11-09 17:45', end: null },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(tail)).toEqual(['MEAL_BREAK_LATE', 'MEAL_BREAK_SHORT', 'OPEN_BREAK']);
  });

  it('clocking out for lunch is a meal: the day is checked as one work period', () => {
    const short = laborSummary(
      [
        shift('2026-11-09 10:00', '2026-11-09 14:50'),
        shift('2026-11-09 15:00', '2026-11-09 19:00'),
      ],
      policy,
      NOW,
    );
    expect(codes(short)).toEqual(['DAILY_OVERTIME', 'MEAL_BREAK_SHORT']);
    const late = laborSummary(
      [
        shift('2026-11-09 06:00', '2026-11-09 12:00'),
        shift('2026-11-09 12:30', '2026-11-09 18:30'),
      ],
      policy,
      NOW,
    );
    expect(codes(late)).toEqual(['DAILY_OVERTIME', 'MEAL_BREAK_LATE', 'SECOND_MEAL_WAIVABLE']);
  });

  it('no rounding in meal checks: 29½ minutes is short, 5 h 0 min 29 s is late', () => {
    const short = laborSummary(
      [
        {
          id: 'x1',
          clockIn: at('2026-11-09 10:00'),
          clockOut: plus('2026-11-09 18:29', 30),
          breaks: [
            { kind: 'MEAL', start: at('2026-11-09 14:00'), end: plus('2026-11-09 14:29', 30) },
          ],
        },
      ],
      policy,
      NOW,
    );
    expect(codes(short)).toEqual(['MEAL_BREAK_SHORT']);
    const late = laborSummary(
      [
        {
          id: 'x2',
          clockIn: at('2026-11-09 10:00'),
          clockOut: at('2026-11-09 18:30'),
          breaks: [
            {
              kind: 'MEAL',
              start: plus('2026-11-09 15:00', 29),
              end: plus('2026-11-09 15:30', 29),
            },
          ],
        },
      ],
      policy,
      NOW,
    );
    expect(codes(late)).toEqual(['MEAL_BREAK_LATE']);
  });

  it('minutes are rounded once per workday, not per shift', () => {
    const r = laborSummary(
      [
        {
          id: 'r1',
          clockIn: at('2026-11-09 10:00'),
          clockOut: plus('2026-11-09 12:00', 30),
          breaks: [],
        },
        {
          id: 'r2',
          clockIn: at('2026-11-09 13:00'),
          clockOut: plus('2026-11-09 15:00', 30),
          breaks: [],
        },
        {
          id: 'r3',
          clockIn: at('2026-11-09 16:00'),
          clockOut: plus('2026-11-09 18:00', 30),
          breaks: [],
        },
      ],
      policy,
      NOW,
    );
    // 361.5 minutes exactly.
    expect(r.totals.workedMinutes).toBe(362);
    expect(r.flags).toEqual([]);
  });

  it('a meal punched in two pieces is one meal; a short second meal is flagged', () => {
    const split = laborSummary(
      [
        shift('2026-11-09 08:00', '2026-11-09 20:30', [
          { kind: 'MEAL', start: '2026-11-09 12:00', end: '2026-11-09 12:15' },
          { kind: 'MEAL', start: '2026-11-09 12:15', end: '2026-11-09 12:30' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(split)).toEqual(['DAILY_OVERTIME', 'SECOND_MEAL_WAIVABLE']);
    const shortSecond = laborSummary(
      [
        shift('2026-11-09 08:00', '2026-11-09 20:35', [
          { kind: 'MEAL', start: '2026-11-09 12:00', end: '2026-11-09 12:30' },
          { kind: 'MEAL', start: '2026-11-09 17:00', end: '2026-11-09 17:05' },
        ]),
      ],
      policy,
      NOW,
    );
    expect(codes(shortSecond)).toEqual(['DAILY_OVERTIME', 'SECOND_MEAL_SHORT']);
  });

  it('says when a period cuts a workweek, so weekly figures may be short', () => {
    const one = [shift('2026-11-11 10:00', '2026-11-11 14:00')];
    expect(codes(laborSummary(one, policy, NOW, { from: '2026-11-11', to: '2026-11-14' }))).toEqual(
      ['PARTIAL_WEEK'],
    );
    expect(laborSummary(one, policy, NOW, { from: '2026-11-08', to: '2026-11-14' }).flags).toEqual(
      [],
    );
  });

  it('an open shift whose clock-in is a moment ahead of this clock counts zero, not a crash', () => {
    const r = laborSummary([shift('2026-11-09 10:01', null)], policy, at('2026-11-09 10:00'));
    expect(r.totals.workedMinutes).toBe(0);
    expect(codes(r)).toEqual(['OPEN_SHIFT']);
  });

  it('spring forward: a time in the gap reads an hour later; the short night counts real time', () => {
    expect(zonedInstant('2026-03-08', '02:30', TZ).toISOString()).toBe('2026-03-08T10:30:00.000Z');
    const r = laborSummary([shift('2026-03-07 22:00', '2026-03-08 03:00')], policy, NOW);
    expect(r.totals.workedMinutes).toBe(240);
  });

  it('weekly overtime that starts partway through a day, on a day with daily overtime too', () => {
    const days = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'];
    const seven = days.map((d) => ({
      id: `w${d}`,
      clockIn: at(`${d} 10:00`),
      clockOut: new Date(at(`${d} 10:00`).getTime() + 7 * 3_600_000),
      breaks: [{ kind: 'MEAL' as const, start: at(`${d} 13:00`), end: at(`${d} 13:30`) }],
    }));
    // 7 h × 5 = 6.5 h worked each (meal 30 min) = 32.5 h; Friday 10.5 h worked.
    const friday = shift('2026-11-13 08:00', '2026-11-13 19:00', [
      { kind: 'MEAL', start: '2026-11-13 12:00', end: '2026-11-13 12:30' },
    ]);
    const r = laborSummary([...seven, friday], policy, NOW);
    const fri = r.days.at(-1);
    // 7.5 h of room left: 8 regular → 7.5 regular + 0.5 weekly; 2.5 h daily overtime.
    expect(fri).toMatchObject({
      workday: '2026-11-13',
      workedMinutes: 630,
      regularMinutes: 450,
      overtimeMinutes: 180,
    });
    expect(codes(r)).toEqual(['DAILY_OVERTIME', 'SECOND_MEAL_WAIVABLE', 'WEEKLY_OVERTIME']);
  });

  it('a seventh day over 12 hours: 8 hours overtime, the rest double time', () => {
    const week = [
      '2026-11-08',
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
    ];
    const six = week.map((d) => shift(`${d} 10:00`, `${d} 14:00`));
    const seventh = shift('2026-11-14 06:00', '2026-11-14 20:00', [
      { kind: 'MEAL', start: '2026-11-14 10:00', end: '2026-11-14 10:30' },
      { kind: 'MEAL', start: '2026-11-14 15:00', end: '2026-11-14 15:30' },
    ]);
    const r = laborSummary([...six, seventh], policy, NOW);
    expect(r.days.at(-1)).toMatchObject({
      regularMinutes: 0,
      overtimeMinutes: 480,
      doubleTimeMinutes: 300,
    });
  });
});
