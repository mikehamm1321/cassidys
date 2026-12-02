import { addDays, businessDate, localDateTime } from '../time/business-date';

/**
 * Time clock rules (M9-T08a). Pure: shifts in, worked time and flags out. California
 * defaults (Q-25 to confirm with the owner and the payroll provider):
 *
 * - **Workday** runs from the shop's 4 AM cutoff to the next (the business day), so a
 *   closing shift is not split at midnight. A shift that does cross 4 AM is split there.
 * - **Workweek** is seven workdays from Sunday 4 AM (configurable).
 * - **Daily:** over 8 hours in a workday is overtime, over 12 is double time.
 * - **Weekly:** regular hours past 40 in the workweek become overtime (daily overtime is
 *   never counted twice).
 * - **Seventh day:** working all seven workdays of a workweek makes the seventh day's
 *   first 8 hours overtime and the rest double time.
 * - **Meal periods** are checked over a workday's whole work period: all of the day's
 *   shifts together, with the gaps between them counting as meals (clocking out for lunch
 *   is a meal). The first must start by the end of the fifth hour of work and last 30
 *   minutes; a work period of 6 hours or less may waive it. Over 10 hours needs a second,
 *   by the end of the tenth hour and also 30 minutes, waivable up to 12 hours if the
 *   first was taken. No rounding: a 29½-minute meal is short.
 * - **Rest breaks** are paid and count as work. They are **not checked** (10 minutes per 4
 *   hours is rarely punched): "no flags" does not mean the rest breaks were given.
 *
 * Everything here is a flag for the manager and the payroll provider, not a pay
 * calculation. A missed, late or short meal usually means a premium of one hour's pay
 * (Labor Code §226.7); the flags say so. Minutes are rounded once per workday, for
 * display and payroll; comparisons use exact time.
 */

export type BreakKind = 'MEAL' | 'REST';
export interface ShiftBreak {
  kind: BreakKind;
  start: Date;
  end: Date | null;
}
export interface Shift {
  id: string;
  clockIn: Date;
  clockOut: Date | null;
  breaks: readonly ShiftBreak[];
}

export interface LaborPolicy {
  timeZone: string;
  /** Local time the workday starts ("04:00", the business-day cutoff). */
  workdayStart: string;
  /** 0 = Sunday … 6 = Saturday. */
  workweekStartsOn: number;
  dailyOvertimeAfter: number;
  dailyDoubleTimeAfter: number;
  weeklyOvertimeAfter: number;
  mealBy: number;
  mealMinutes: number;
  mealWaivableUpTo: number;
  secondMealBy: number;
  secondMealWaivableUpTo: number;
}

/** California defaults, in minutes. */
export const CALIFORNIA_LABOR: Omit<LaborPolicy, 'timeZone'> = {
  workdayStart: '04:00',
  workweekStartsOn: 0,
  dailyOvertimeAfter: 8 * 60,
  dailyDoubleTimeAfter: 12 * 60,
  weeklyOvertimeAfter: 40 * 60,
  mealBy: 5 * 60,
  mealMinutes: 30,
  mealWaivableUpTo: 6 * 60,
  secondMealBy: 10 * 60,
  secondMealWaivableUpTo: 12 * 60,
};

export type LaborFlagCode =
  | 'DAILY_OVERTIME'
  | 'DAILY_DOUBLE_TIME'
  | 'WEEKLY_OVERTIME'
  | 'SEVENTH_DAY'
  | 'PARTIAL_WEEK'
  | 'MEAL_BREAK_MISSING'
  | 'MEAL_BREAK_WAIVABLE'
  | 'MEAL_BREAK_LATE'
  | 'MEAL_BREAK_SHORT'
  | 'SECOND_MEAL_MISSING'
  | 'SECOND_MEAL_WAIVABLE'
  | 'SECOND_MEAL_LATE'
  | 'SECOND_MEAL_SHORT'
  | 'OPEN_SHIFT'
  | 'OPEN_BREAK';

export interface LaborFlag {
  code: LaborFlagCode;
  /** The shift (open flags; meal flags name the workday's first shift). */
  shiftId?: string;
  /** The workday (overtime and meal flags) or the workweek's first day (PARTIAL_WEEK). */
  workday?: string;
  minutes?: number;
  message: string;
}

export interface DayLabor {
  workday: string;
  workedMinutes: number;
  regularMinutes: number;
  overtimeMinutes: number;
  doubleTimeMinutes: number;
}

export interface LaborTotals {
  workedMinutes: number;
  regularMinutes: number;
  overtimeMinutes: number;
  doubleTimeMinutes: number;
}

export interface LaborSummary {
  days: DayLabor[];
  totals: LaborTotals;
  flags: LaborFlag[];
}

const MINUTE = 60_000;
const PREMIUM = 'a meal premium (one hour of pay) may be owed';

/**
 * The instant of a local date and time in a time zone (daylight saving included). A time
 * that does not exist (the spring-forward gap) comes out an hour later, as clocks show it.
 */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const wanted = Date.UTC(y, m - 1, d, hh, mm);
  const offsetAt = (instant: number) => {
    const local = localDateTime(new Date(instant), timeZone);
    const [ly, lm, ld] = local.date.split('-').map(Number) as [number, number, number];
    const [lh, lmin] = local.time.split(':').map(Number) as [number, number];
    return Date.UTC(ly, lm - 1, ld, lh % 24, lmin) - instant;
  };
  // Local = UTC + offset, so UTC = wanted − offset; the offset is read at the guess.
  const first = wanted - offsetAt(wanted);
  const second = wanted - offsetAt(first);
  // A real local time reads back as itself; one in the gap does not, and `first` (read
  // with the offset from before the change) is the clock time an hour later.
  return new Date(second + offsetAt(second) === wanted ? second : first);
}

interface Span {
  start: number;
  end: number;
}

/** Spans sorted, with touching or overlapping ones joined. */
function merge(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].filter((x) => x.end > x.start).sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** `spans` minus `holes`. */
function subtract(spans: readonly Span[], holes: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const span of spans) {
    let cursor = span.start;
    for (const hole of holes) {
      if (hole.end <= cursor || hole.start >= span.end) continue;
      if (hole.start > cursor) out.push({ start: cursor, end: hole.start });
      cursor = Math.max(cursor, hole.end);
    }
    if (span.end > cursor) out.push({ start: cursor, end: span.end });
  }
  return out;
}

const total = (spans: readonly Span[]) => spans.reduce((s, x) => s + (x.end - x.start), 0);
const minutes = (ms: number) => Math.round(ms / MINUTE);

/** When a shift ends for counting: clock-out, or now (never before clock-in). */
function shiftEnd(shift: Shift, now: Date): number {
  if (shift.clockOut !== null) return shift.clockOut.getTime();
  // An open shift lasts at least to its last recorded moment (the hub clock may be behind).
  return Math.max(
    now.getTime(),
    shift.clockIn.getTime(),
    ...shift.breaks.flatMap((b) => [b.start.getTime(), b.end?.getTime() ?? 0]),
  );
}

function check(shift: Shift, now: Date): void {
  if (shift.clockOut !== null && shift.clockOut.getTime() < shift.clockIn.getTime())
    throw new Error(`Shift ${shift.id}: clock-out is before clock-in`);
  const end = shiftEnd(shift, now);
  for (const b of shift.breaks) {
    if (b.end !== null && b.end.getTime() < b.start.getTime())
      throw new Error(`Shift ${shift.id}: a break ends before it starts`);
    if (b.start.getTime() < shift.clockIn.getTime() || b.start.getTime() > end)
      throw new Error(`Shift ${shift.id}: a break starts outside the shift`);
  }
}

/** A break's span; an unended break ends with the shift (clock-out or now). */
function breakSpan(b: ShiftBreak, end: number): Span {
  return { start: b.start.getTime(), end: Math.min(b.end?.getTime() ?? end, end) };
}

/** Meal checks over one workday's whole work period (exact times, no rounding). */
function mealFlags(
  workday: string,
  shifts: readonly Shift[],
  policy: LaborPolicy,
  now: Date,
): LaborFlag[] {
  const ordered = [...shifts].sort((a, b) => a.clockIn.getTime() - b.clockIn.getTime());
  const onClock = ordered.map((s) => ({ start: s.clockIn.getTime(), end: shiftEnd(s, now) }));
  const gaps: Span[] = [];
  for (let i = 1; i < onClock.length; i++) {
    const before = onClock[i - 1];
    const after = onClock[i];
    if (before !== undefined && after !== undefined && after.start > before.end)
      gaps.push({ start: before.end, end: after.start });
  }
  const meals = merge([
    ...gaps,
    ...ordered.flatMap((s) =>
      s.breaks.filter((b) => b.kind === 'MEAL').map((b) => breakSpan(b, shiftEnd(s, now))),
    ),
  ]);
  const work = subtract(merge(onClock), meals);
  const worked = total(work);
  const workedBefore = (at: number) =>
    total(
      work
        .map((w) => ({ start: w.start, end: Math.min(w.end, at) }))
        .filter((w) => w.end > w.start),
    );
  const ms = (mins: number) => mins * MINUTE;
  const flags: LaborFlag[] = [];
  const flag = (code: LaborFlagCode, message: string) => {
    const firstShift = ordered[0]?.id;
    flags.push({
      code,
      ...(firstShift === undefined ? {} : { shiftId: firstShift }),
      workday,
      minutes: minutes(worked),
      message,
    });
  };
  const [first, second] = meals;
  if (worked > ms(policy.mealBy)) {
    if (first === undefined) {
      if (worked <= ms(policy.mealWaivableUpTo))
        flag(
          'MEAL_BREAK_WAIVABLE',
          `No meal break on a work period of 6 hours or less: fine only with a signed waiver, otherwise ${PREMIUM}`,
        );
      else flag('MEAL_BREAK_MISSING', `No meal break on a work period over 6 hours: ${PREMIUM}`);
    } else {
      if (workedBefore(first.start) > ms(policy.mealBy))
        flag('MEAL_BREAK_LATE', `The meal break started after the fifth hour of work: ${PREMIUM}`);
      if (first.end - first.start < ms(policy.mealMinutes))
        flag('MEAL_BREAK_SHORT', `The meal break was under 30 minutes: ${PREMIUM}`);
    }
  }
  if (worked > ms(policy.secondMealBy)) {
    if (second === undefined) {
      if (worked <= ms(policy.secondMealWaivableUpTo) && first !== undefined)
        flag(
          'SECOND_MEAL_WAIVABLE',
          `No second meal break on a work period of 12 hours or less: fine only with a waiver, otherwise ${PREMIUM}`,
        );
      else
        flag(
          'SECOND_MEAL_MISSING',
          `No second meal break on a work period over 10 hours: ${PREMIUM}`,
        );
    } else {
      if (workedBefore(second.start) > ms(policy.secondMealBy))
        flag(
          'SECOND_MEAL_LATE',
          `The second meal break started after the tenth hour of work: ${PREMIUM}`,
        );
      if (second.end - second.start < ms(policy.mealMinutes))
        flag('SECOND_MEAL_SHORT', `The second meal break was under 30 minutes: ${PREMIUM}`);
    }
  }
  return flags;
}

/** Worked milliseconds per workday, splitting at each workday start. */
function addByWorkday(
  spans: readonly Span[],
  policy: LaborPolicy,
  into: Map<string, number>,
): void {
  for (const span of spans) {
    let start = span.start;
    while (start < span.end) {
      let day = businessDate(new Date(start), policy.timeZone, policy.workdayStart);
      let next = zonedInstant(addDays(day, 1), policy.workdayStart, policy.timeZone).getTime();
      // A workday start inside the fall-back hour happens twice; the workday turned at the
      // first one, so a span starting after it is on the new workday (never a negative span).
      if (next <= start) {
        day = addDays(day, 1);
        next = zonedInstant(addDays(day, 1), policy.workdayStart, policy.timeZone).getTime();
      }
      const end = Math.min(span.end, next);
      into.set(day, (into.get(day) ?? 0) + (end - start));
      start = end;
    }
  }
}

/** The workweek a workday belongs to, named by its first workday. */
export function weekOf(workday: string, startsOn: number): string {
  const [y, m, d] = workday.split('-').map(Number) as [number, number, number];
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(workday, -((weekday - startsOn + 7) % 7));
}

/**
 * Worked time, its split into regular, overtime and double time, and the flags for one
 * employee's shifts. Weekly overtime and the seventh day need whole workweeks: pass
 * `period` (the workdays asked for) and a workweek that reaches outside it is flagged
 * PARTIAL_WEEK, as its weekly figures may be short.
 */
export function laborSummary(
  shifts: readonly Shift[],
  policy: LaborPolicy,
  now: Date,
  period?: { from: string; to: string },
): LaborSummary {
  const flags: LaborFlag[] = [];
  const perDayMs = new Map<string, number>();
  const shiftsByDay = new Map<string, Shift[]>();
  for (const shift of shifts) {
    check(shift, now);
    const end = shiftEnd(shift, now);
    const meals = merge(
      shift.breaks.filter((b) => b.kind === 'MEAL').map((b) => breakSpan(b, end)),
    );
    addByWorkday(subtract([{ start: shift.clockIn.getTime(), end }], meals), policy, perDayMs);
    const day = businessDate(shift.clockIn, policy.timeZone, policy.workdayStart);
    shiftsByDay.set(day, [...(shiftsByDay.get(day) ?? []), shift]);
    if (shift.clockOut === null)
      flags.push({ code: 'OPEN_SHIFT', shiftId: shift.id, message: 'Still clocked in' });
    if (shift.breaks.some((b) => b.end === null))
      flags.push({
        code: 'OPEN_BREAK',
        shiftId: shift.id,
        message:
          shift.clockOut === null
            ? 'On a break that has not ended'
            : 'A break was never ended: it is counted as ending at clock-out',
      });
  }
  for (const [day, dayShifts] of [...shiftsByDay].sort(([a], [b]) => a.localeCompare(b)))
    flags.push(...mealFlags(day, dayShifts, policy, now));

  const perDay = new Map([...perDayMs].map(([day, ms]) => [day, minutes(ms)]));
  const days: DayLabor[] = [];
  const weeks = new Map<string, string[]>();
  for (const day of [...perDay.keys()].sort()) {
    const week = weekOf(day, policy.workweekStartsOn);
    weeks.set(week, [...(weeks.get(week) ?? []), day]);
  }
  for (const [week, workdays] of weeks) {
    if (period !== undefined && (week < period.from || addDays(week, 6) > period.to))
      flags.push({
        code: 'PARTIAL_WEEK',
        workday: week,
        message: `Only part of the workweek starting ${week} is included: weekly overtime and the seventh day may be missing`,
      });
    const worksAllSeven = Array.from({ length: 7 }, (_, i) => addDays(week, i)).every(
      (d) => (perDay.get(d) ?? 0) > 0,
    );
    let weekRegular = 0;
    for (const workday of workdays) {
      const worked = perDay.get(workday) ?? 0;
      let regular: number;
      let overtime: number;
      let doubleTime: number;
      if (worksAllSeven && workday === addDays(week, 6)) {
        regular = 0;
        overtime = Math.min(worked, policy.dailyOvertimeAfter);
        doubleTime = Math.max(0, worked - policy.dailyOvertimeAfter);
        flags.push({
          code: 'SEVENTH_DAY',
          workday,
          minutes: worked,
          message: 'Seventh day worked in the workweek: overtime from the first hour',
        });
      } else {
        regular = Math.min(worked, policy.dailyOvertimeAfter);
        overtime = Math.max(
          0,
          Math.min(worked, policy.dailyDoubleTimeAfter) - policy.dailyOvertimeAfter,
        );
        doubleTime = Math.max(0, worked - policy.dailyDoubleTimeAfter);
        if (overtime > 0)
          flags.push({
            code: 'DAILY_OVERTIME',
            workday,
            minutes: overtime,
            message: 'Over 8 hours in a workday',
          });
        if (doubleTime > 0)
          flags.push({
            code: 'DAILY_DOUBLE_TIME',
            workday,
            minutes: doubleTime,
            message: 'Over 12 hours in a workday',
          });
      }
      // Regular hours past 40 in the workweek become overtime.
      const room = Math.max(0, policy.weeklyOvertimeAfter - weekRegular);
      const weekly = Math.max(0, regular - room);
      if (weekly > 0) {
        regular -= weekly;
        overtime += weekly;
        flags.push({
          code: 'WEEKLY_OVERTIME',
          workday,
          minutes: weekly,
          message: 'Over 40 regular hours in the workweek',
        });
      }
      weekRegular += regular;
      days.push({
        workday,
        workedMinutes: worked,
        regularMinutes: regular,
        overtimeMinutes: overtime,
        doubleTimeMinutes: doubleTime,
      });
    }
  }
  const totals = days.reduce<LaborTotals>(
    (t, d) => ({
      workedMinutes: t.workedMinutes + d.workedMinutes,
      regularMinutes: t.regularMinutes + d.regularMinutes,
      overtimeMinutes: t.overtimeMinutes + d.overtimeMinutes,
      doubleTimeMinutes: t.doubleTimeMinutes + d.doubleTimeMinutes,
    }),
    { workedMinutes: 0, regularMinutes: 0, overtimeMinutes: 0, doubleTimeMinutes: 0 },
  );
  return { days, totals, flags };
}
