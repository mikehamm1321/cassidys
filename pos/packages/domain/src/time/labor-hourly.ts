import { addDays, businessDate, localDateTime } from './business-date';
import {
  laborSummary,
  zonedInstant,
  type LaborPolicy,
  type LaborTotals,
  type Shift,
} from '../labor/rules';
import { dayPayCents, rateOn, type PayRate } from '../labor/cost';
import { minutesOfDay } from '../labor/shift-plan';
import { allocateByWeights } from '../money/allocate';
import { cents } from '../money/cents';
import { divideRounded } from '../money/rounding';

/**
 * R3 labor depth (docs/specifications/LABOR_REPORTS.md). Pure: shifts, pay rates and the
 * published plan in; labor by hour or quarter-hour, planned against worked minutes, and the
 * week's overtime projection out.
 *
 * Everything starts from `laborSummary`, the time clock's own rules, so a person's minutes
 * and pay for a workday are exactly the daily labor report's. The hourly view only decides
 * where in the day those minutes and that pay fall:
 *
 * - **Minutes**: the workday's rounded minutes are shared over its slots in proportion to
 *   the exact time worked in each (largest remainder), so they add back to the day.
 * - **Pay** (the overtime rule): a person's whole pay for a workday, regular plus overtime
 *   at 1.5× and double time at 2× (weekly overtime over the whole workweek included), is
 *   spread over that day's worked time pro rata, the same way. Overtime is not pinned to the
 *   last hours of the shift: weekly overtime has no clock time of its own, and the daily
 *   figure must still add up to the cent.
 */

/** A half-open span of instants, in milliseconds. */
export interface TimeSpan {
  start: number;
  end: number;
}

const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const DAY_MINUTES = 24 * 60;

function merge(spans: readonly TimeSpan[]): TimeSpan[] {
  const out: TimeSpan[] = [];
  for (const s of [...spans].filter((x) => x.end > x.start).sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last !== undefined && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

function subtract(spans: readonly TimeSpan[], holes: readonly TimeSpan[]): TimeSpan[] {
  const out: TimeSpan[] = [];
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

/**
 * A shift's worked time: clock-in to clock-out (an open shift to now, or its last recorded
 * moment) less its meal breaks (an unended break runs to the end), as `laborSummary` counts.
 */
export function workedSpans(shift: Shift, now: Date): TimeSpan[] {
  const end =
    shift.clockOut !== null
      ? shift.clockOut.getTime()
      : Math.max(
          now.getTime(),
          shift.clockIn.getTime(),
          ...shift.breaks.flatMap((b) => [b.start.getTime(), b.end?.getTime() ?? 0]),
        );
  const meals = merge(
    shift.breaks
      .filter((b) => b.kind === 'MEAL')
      .map((b) => ({ start: b.start.getTime(), end: Math.min(b.end?.getTime() ?? end, end) })),
  );
  return subtract([{ start: shift.clockIn.getTime(), end }], meals);
}

/** A span cut at each workday start (the business-day cutoff), as the time clock cuts it. */
export function byWorkday(
  span: TimeSpan,
  policy: Pick<LaborPolicy, 'timeZone' | 'workdayStart'>,
): { workday: string; start: number; end: number }[] {
  const out: { workday: string; start: number; end: number }[] = [];
  let start = span.start;
  while (start < span.end) {
    let day = businessDate(new Date(start), policy.timeZone, policy.workdayStart);
    let next = zonedInstant(addDays(day, 1), policy.workdayStart, policy.timeZone).getTime();
    // A workday start inside a fall-back hour happens twice (as in the time clock's rules).
    if (next <= start) {
      day = addDays(day, 1);
      next = zonedInstant(addDays(day, 1), policy.workdayStart, policy.timeZone).getTime();
    }
    const end = Math.min(span.end, next);
    out.push({ workday: day, start, end });
    start = end;
  }
  return out;
}

/** The slots of the shop's day: minute-of-day starts from the cutoff, wrapping at midnight. */
export function daySlots(workdayStart: string, stepMinutes: 15 | 60): number[] {
  const first = Math.floor(minutesOfDay(workdayStart.slice(0, 5)) / stepMinutes) * stepMinutes;
  return Array.from(
    { length: DAY_MINUTES / stepMinutes },
    (_, i) => (first + i * stepMinutes) % DAY_MINUTES,
  );
}

/** A minute of the day as "HH:MM". */
export function slotTime(minuteOfDay: number): string {
  const m = ((minuteOfDay % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** The slot (minute of day it starts) an instant falls in, by the shop's wall clock. */
export function slotOf(at: number, timeZone: string, stepMinutes: 15 | 60): number {
  const local = minutesOfDay(localDateTime(new Date(at), timeZone).time);
  return Math.floor(local / stepMinutes) * stepMinutes;
}

/**
 * Exact worked milliseconds per workday and slot. Spans are cut at every quarter-hour of UTC
 * time: every time zone in use is a whole number of quarter-hours from UTC, so each piece
 * lies in one local quarter-hour (a fall-back hour's two passes share their slots).
 */
function slotMs(
  spans: readonly TimeSpan[],
  policy: Pick<LaborPolicy, 'timeZone' | 'workdayStart'>,
  stepMinutes: 15 | 60,
): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  for (const span of spans)
    for (const piece of byWorkday(span, policy)) {
      let day = out.get(piece.workday);
      if (day === undefined) out.set(piece.workday, (day = new Map<number, number>()));
      let cursor = piece.start;
      while (cursor < piece.end) {
        const end = Math.min(piece.end, Math.floor(cursor / QUARTER) * QUARTER + QUARTER);
        const slot = slotOf(cursor, policy.timeZone, stepMinutes);
        day.set(slot, (day.get(slot) ?? 0) + (end - cursor));
        cursor = end;
      }
    }
  return out;
}

export interface SlotPerson {
  name: string;
  shifts: readonly Shift[];
  rates: readonly PayRate[];
}

export interface SlotLabor {
  /** Minute of the day the slot starts. */
  start: number;
  workedMinutes: number;
  laborCents: number;
  /** Minutes by someone with no pay rate that day (not in laborCents). */
  unpricedMinutes: number;
}

export interface SlotLaborResult {
  /** Every slot of the shop's day, from the cutoff, added up over `dates`. */
  slots: SlotLabor[];
  /** The same figures by workday, one per date (they equal `laborByDay`). */
  days: { workday: string; workedMinutes: number; laborCents: number; unpricedMinutes: number }[];
  missingRates: string[];
}

/**
 * Labor by slot of the shop's day over `dates`. Each person's workday minutes and pay come
 * from `laborSummary` and `dayPayCents`, exactly as the daily labor report has them (pass
 * the whole workweeks' shifts, so weekly overtime is right), then are shared out over the
 * day's slots by the exact time worked in each.
 */
export function laborBySlot(
  people: readonly SlotPerson[],
  policy: LaborPolicy,
  now: Date,
  dates: readonly string[],
  stepMinutes: 15 | 60,
): SlotLaborResult {
  const order = daySlots(policy.workdayStart, stepMinutes);
  const slots = new Map<number, SlotLabor>(
    order.map((start) => [start, { start, workedMinutes: 0, laborCents: 0, unpricedMinutes: 0 }]),
  );
  const days = new Map(
    dates.map((workday) => [
      workday,
      { workday, workedMinutes: 0, laborCents: 0, unpricedMinutes: 0 },
    ]),
  );
  const missing = new Set<string>();
  for (const person of people) {
    const summary = laborSummary(person.shifts, policy, now);
    const exact = slotMs(
      person.shifts.flatMap((s) => workedSpans(s, now)),
      policy,
      stepMinutes,
    );
    for (const day of summary.days) {
      const dayRow = days.get(day.workday);
      if (dayRow === undefined || day.workedMinutes === 0) continue;
      const bySlot = [...(exact.get(day.workday) ?? new Map<number, number>())];
      const weights = bySlot.map(([, ms]) => ms);
      if (weights.every((w) => w === 0)) continue; // cannot happen: minutes come from these
      // Minutes are shared with the same largest-remainder split as the cents.
      const minutes = allocateByWeights(cents(day.workedMinutes), weights);
      const rate = rateOn(person.rates, day.workday);
      const pay =
        rate === undefined
          ? weights.map(() => 0)
          : allocateByWeights(cents(dayPayCents(day, rate)), weights);
      if (rate === undefined) missing.add(person.name);
      bySlot.forEach(([start], i) => {
        const slot = slots.get(start);
        if (slot === undefined) return; // every minute of the day has a slot
        const m = minutes[i] ?? 0;
        const c = pay[i] ?? 0;
        slot.workedMinutes += m;
        slot.laborCents += c;
        dayRow.workedMinutes += m;
        dayRow.laborCents += c;
        if (rate === undefined) {
          slot.unpricedMinutes += m;
          dayRow.unpricedMinutes += m;
        }
      });
    }
  }
  return {
    slots: [...slots.values()],
    days: [...days.values()],
    missingRates: [...missing].sort((a, b) => a.localeCompare(b)),
  };
}

export interface LaborRatios {
  laborBps: number | null;
  salesPerLaborHourCents: number | null;
  ordersPerLaborHourHundredths: number | null;
  laborCentsPerOrder: number | null;
}

const half = (a: bigint, b: bigint) => Number(divideRounded(a, b, 'HALF_UP'));

/**
 * The ratios for a slot or a total, each rounded half up. A ratio is null when its
 * denominator is 0 (labor % also when net sales are not positive, as the daily report).
 */
export function laborRatios(x: {
  workedMinutes: number;
  laborCents: number;
  netSalesCents: number;
  orders: number;
}): LaborRatios {
  const minutes = BigInt(x.workedMinutes);
  return {
    laborBps:
      x.netSalesCents > 0 ? half(BigInt(x.laborCents) * 10_000n, BigInt(x.netSalesCents)) : null,
    salesPerLaborHourCents:
      x.workedMinutes > 0 ? half(BigInt(x.netSalesCents) * 60n, minutes) : null,
    ordersPerLaborHourHundredths:
      x.workedMinutes > 0 ? half(BigInt(x.orders) * 6000n, minutes) : null,
    laborCentsPerOrder: x.orders > 0 ? half(BigInt(x.laborCents), BigInt(x.orders)) : null,
  };
}

// ---- planned against worked ---------------------------------------------------------------

export interface PlannedTimes {
  /** The local date the shift starts. */
  date: string;
  /** "HH:MM" local. */
  start: string;
  /** "HH:MM" local; at or before `start` means the next day. */
  end: string;
}

/**
 * A planned shift as instants: its local start and end in the shop's time zone, so a shift
 * across a daylight-saving change lasts the time it really would (11 hours from 5 PM to 3 AM
 * on the fall-back night).
 */
export function plannedSpan(p: PlannedTimes, timeZone: string): TimeSpan {
  const start = zonedInstant(p.date, p.start, timeZone).getTime();
  const endDate = minutesOfDay(p.end) <= minutesOfDay(p.start) ? addDays(p.date, 1) : p.date;
  const end = zonedInstant(endDate, p.end, timeZone).getTime();
  return { start, end: Math.max(start, end) };
}

/** Minutes per workday of some spans (overlaps counted once), rounded once per workday. */
function minutesPerWorkday(
  spans: readonly TimeSpan[],
  policy: Pick<LaborPolicy, 'timeZone' | 'workdayStart'>,
): Map<string, { minutes: number; firstStart: number }> {
  const ms = new Map<string, { ms: number; firstStart: number }>();
  for (const span of merge(spans))
    for (const piece of byWorkday(span, policy)) {
      const row = ms.get(piece.workday) ?? { ms: 0, firstStart: piece.start };
      row.ms += piece.end - piece.start;
      row.firstStart = Math.min(row.firstStart, piece.start);
      ms.set(piece.workday, row);
    }
  return new Map(
    [...ms].map(([day, r]) => [
      day,
      { minutes: Math.round(r.ms / MINUTE), firstStart: r.firstStart },
    ]),
  );
}

export type ScheduleStatus = 'PLANNED_AND_WORKED' | 'UNPLANNED' | 'NOT_CLOCKED_IN' | 'UPCOMING';

export interface SchedulePerson {
  id: string;
  displayName: string;
  shifts: readonly Shift[];
  /** Published planned shifts only. */
  planned: readonly PlannedTimes[];
}

export interface ScheduleRow {
  date: string;
  employee: { id: string; displayName: string };
  plannedMinutes: number;
  workedMinutes: number;
  differenceMinutes: number;
  status: ScheduleStatus;
}

/**
 * Planned against worked minutes per business day and person. Worked minutes are the time
 * clock's (`laborSummary`: meals unpaid, a shift split at the cutoff, rounded per workday);
 * planned minutes are the published shifts' length, split at the cutoff the same way. A
 * plan has no meal breaks, so a planned 8-hour shift with a 30-minute meal shows −30.
 */
export function scheduleRows(
  people: readonly SchedulePerson[],
  policy: LaborPolicy,
  now: Date,
  dates: readonly string[],
): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  for (const person of people) {
    const worked = new Map(
      laborSummary(person.shifts, policy, now).days.map((d) => [d.workday, d.workedMinutes]),
    );
    const planned = minutesPerWorkday(
      person.planned.map((p) => plannedSpan(p, policy.timeZone)),
      policy,
    );
    for (const date of dates) {
      const w = worked.get(date) ?? 0;
      const p = planned.get(date);
      const pm = p?.minutes ?? 0;
      if (w === 0 && pm === 0) continue;
      const status: ScheduleStatus =
        w > 0
          ? pm > 0
            ? 'PLANNED_AND_WORKED'
            : 'UNPLANNED'
          : (p?.firstStart ?? 0) > now.getTime()
            ? 'UPCOMING'
            : 'NOT_CLOCKED_IN';
      rows.push({
        date,
        employee: { id: person.id, displayName: person.displayName },
        plannedMinutes: pm,
        workedMinutes: w,
        differenceMinutes: w - pm,
        status,
      });
    }
  }
  return rows.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.employee.displayName.localeCompare(b.employee.displayName) ||
      a.employee.id.localeCompare(b.employee.id),
  );
}

// ---- this week's overtime -----------------------------------------------------------------

export interface OvertimeWeekPerson {
  soFar: LaborTotals;
  plannedRemainingMinutes: number;
  projected: LaborTotals;
  clockedIn: boolean;
}

const ZERO: LaborTotals = {
  workedMinutes: 0,
  regularMinutes: 0,
  overtimeMinutes: 0,
  doubleTimeMinutes: 0,
};

function weekTotals(
  shifts: readonly Shift[],
  policy: LaborPolicy,
  now: Date,
  week: ReadonlySet<string>,
): LaborTotals {
  return laborSummary(shifts, policy, now)
    .days.filter((d) => week.has(d.workday))
    .reduce<LaborTotals>(
      (t, d) => ({
        workedMinutes: t.workedMinutes + d.workedMinutes,
        regularMinutes: t.regularMinutes + d.regularMinutes,
        overtimeMinutes: t.overtimeMinutes + d.overtimeMinutes,
        doubleTimeMinutes: t.doubleTimeMinutes + d.doubleTimeMinutes,
      }),
      ZERO,
    );
}

/**
 * One person's workweek: hours so far (an open shift counted to now) and projected, adding
 * the published plan's time still ahead. A planned shift not started yet counts whole; one
 * under way counts from now to its planned end only while the person is clocked in (someone
 * who left early is not projected back). Planned time has no meal breaks, so a projection
 * errs high. Both are split by the time clock's own rules over the whole workweek.
 */
export function overtimeWeek(
  shifts: readonly Shift[],
  planned: readonly PlannedTimes[],
  policy: LaborPolicy,
  now: Date,
  weekStart: string,
): OvertimeWeekPerson {
  const week = new Set(Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)));
  const at = now.getTime();
  const clockedIn = shifts.some((s) => s.clockOut === null);
  const ahead: TimeSpan[] = [];
  for (const p of planned) {
    const span = plannedSpan(p, policy.timeZone);
    if (span.end <= at) continue;
    if (span.start >= at) ahead.push(span);
    else if (clockedIn) ahead.push({ start: at, end: span.end });
  }
  const synthetic: Shift[] = merge(ahead).map((s, i) => ({
    id: `planned-${String(i)}`,
    clockIn: new Date(s.start),
    clockOut: new Date(s.end),
    breaks: [],
  }));
  const soFar = weekTotals(shifts, policy, now, week);
  const projected =
    synthetic.length === 0 ? soFar : weekTotals([...shifts, ...synthetic], policy, now, week);
  return {
    soFar,
    plannedRemainingMinutes: projected.workedMinutes - soFar.workedMinutes,
    projected,
    clockedIn,
  };
}
