/**
 * Advance shift planning (M9-T09a): the conflict rules. Pure: planned shifts, the times
 * people cannot work and who is still employed in, warnings out. A warning never stops a
 * manager saving; publishing a week with warnings needs an explicit acknowledgement (the
 * hub enforces that, not this file).
 *
 * Planned shifts are local shop wall-clock times (a date and "HH:MM" start and end). An end
 * at or before the start means the shift passes midnight and ends the next day. Everything
 * is compared on the wall clock, never as instants: a plan says "5 PM to 1 AM" whatever the
 * daylight saving offset, and no planned time is ever turned into worked or paid time.
 */

export interface PlannedShiftTimes {
  id: string;
  employeeId: string;
  /** YYYY-MM-DD, the local date the shift starts. */
  date: string;
  /** "HH:MM" local. */
  start: string;
  /** "HH:MM" local; at or before `start` means the next day. */
  end: string;
}

/**
 * A time someone cannot work: every week on a weekday (0 = Sunday … 6 = Saturday), or on
 * one date. Without times it is the whole day; with times, an end at or before the start
 * passes midnight, as for shifts.
 */
export interface UnavailableTime {
  id: string;
  employeeId: string;
  weekday: number | null;
  date: string | null;
  start: string | null;
  end: string | null;
}

export interface PlanEmployee {
  id: string;
  displayName: string;
  active: boolean;
}

export type ShiftConflictCode = 'SHIFT_OVERLAP' | 'SHIFT_UNAVAILABLE' | 'SHIFT_INACTIVE_EMPLOYEE';

export interface ShiftConflict {
  code: ShiftConflictCode;
  /** The shift the warning is about (for an overlap, the one that starts first). */
  shiftId: string;
  employeeId: string;
  /** SHIFT_OVERLAP: the other shift. */
  otherShiftId?: string;
  /** SHIFT_UNAVAILABLE: the unavailable time it falls in. */
  unavailableId?: string;
  message: string;
}

const DAY = 24 * 60;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "HH:MM" as minutes after midnight. */
export function minutesOfDay(time: string): number {
  const m = TIME.exec(time);
  if (m === null) throw new RangeError(`Not a time of day: ${time}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Days since 1970-01-01 for a calendar date (no time zone: a wall-clock day number). */
function dayNumber(date: string): number {
  const m = DATE.exec(date);
  if (m === null) throw new RangeError(`Not a date: ${date}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

function weekdayOf(day: number): number {
  // 1970-01-01 was a Thursday.
  return (((day + 4) % 7) + 7) % 7;
}

/** Whether a shift's end time falls on the next day. */
export function passesMidnight(start: string, end: string): boolean {
  return minutesOfDay(end) <= minutesOfDay(start);
}

/** A shift's length in minutes (an overnight shift counts on into the next day). */
export function plannedMinutes(start: string, end: string): number {
  const from = minutesOfDay(start);
  const to = minutesOfDay(end);
  return to > from ? to - from : to + DAY - from;
}

interface Span {
  from: number;
  to: number;
}

/** A shift as wall-clock minutes since 1970-01-01, half open: [from, to). */
function shiftSpan(s: PlannedShiftTimes): Span {
  const from = dayNumber(s.date) * DAY + minutesOfDay(s.start);
  return { from, to: from + plannedMinutes(s.start, s.end) };
}

function spanOnDay(day: number, start: string | null, end: string | null): Span {
  if (start === null || end === null) return { from: day * DAY, to: (day + 1) * DAY };
  const from = day * DAY + minutesOfDay(start);
  return { from, to: from + plannedMinutes(start, end) };
}

const overlaps = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/** The unavailable time's spans that could touch [from, to). */
function unavailableSpans(u: UnavailableTime, around: Span): Span[] {
  if (u.date !== null) return [spanOnDay(dayNumber(u.date), u.start, u.end)];
  if (u.weekday === null) return [];
  const spans: Span[] = [];
  // One day before covers an overnight window that started the evening before.
  const first = Math.floor(around.from / DAY) - 1;
  const last = Math.floor((around.to - 1) / DAY);
  for (let day = first; day <= last; day++)
    if (weekdayOf(day) === u.weekday) spans.push(spanOnDay(day, u.start, u.end));
  return spans;
}

function clock(time: string): string {
  const minutes = minutesOfDay(time);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}${m === 0 ? '' : `:${String(m).padStart(2, '0')}`} ${h < 12 ? 'AM' : 'PM'}`;
}

function dayLabel(date: string): string {
  return `${WEEKDAYS[weekdayOf(dayNumber(date))] ?? ''} ${date}`;
}

/** "every Tuesday 9 AM–3 PM" or "on 2026-11-12, all day", for a warning. */
export function describeUnavailable(u: UnavailableTime): string {
  const when = u.date !== null ? `on ${u.date}` : `every ${WEEKDAYS[u.weekday ?? -1] ?? 'week'}`;
  const times =
    u.start === null || u.end === null ? 'all day' : `${clock(u.start)}–${clock(u.end)}`;
  return `${when}, ${times}`;
}

/**
 * Every warning for a set of planned shifts, in a stable order (by shift start, then
 * code): two shifts of one person that overlap (touching end to start is fine), a shift
 * inside a time the person cannot work, and a shift for someone no longer active (or not
 * on the staff list at all).
 */
export function shiftConflicts(input: {
  shifts: readonly PlannedShiftTimes[];
  unavailable: readonly UnavailableTime[];
  employees: readonly PlanEmployee[];
}): ShiftConflict[] {
  const people = new Map(input.employees.map((e) => [e.id, e]));
  const nameOf = (id: string) => people.get(id)?.displayName ?? 'Someone not on the staff list';
  const spans = input.shifts
    .map((s) => ({ shift: s, span: shiftSpan(s) }))
    .sort(
      (a, b) =>
        a.span.from - b.span.from || a.span.to - b.span.to || a.shift.id.localeCompare(b.shift.id),
    );
  const found: { at: number; order: number; conflict: ShiftConflict }[] = [];
  spans.forEach(({ shift, span }, i) => {
    const name = nameOf(shift.employeeId);
    if (people.get(shift.employeeId)?.active !== true)
      found.push({
        at: span.from,
        order: 0,
        conflict: {
          code: 'SHIFT_INACTIVE_EMPLOYEE',
          shiftId: shift.id,
          employeeId: shift.employeeId,
          message: `${name} is not an active employee (${dayLabel(shift.date)})`,
        },
      });
    for (const later of spans.slice(i + 1)) {
      if (later.span.from >= span.to) break;
      if (later.shift.employeeId !== shift.employeeId) continue;
      found.push({
        at: span.from,
        order: 1,
        conflict: {
          code: 'SHIFT_OVERLAP',
          shiftId: shift.id,
          otherShiftId: later.shift.id,
          employeeId: shift.employeeId,
          message: `${name} has two shifts at the same time (${dayLabel(shift.date)} ${clock(shift.start)}–${clock(shift.end)} and ${dayLabel(later.shift.date)} ${clock(later.shift.start)}–${clock(later.shift.end)})`,
        },
      });
    }
    for (const u of input.unavailable) {
      if (u.employeeId !== shift.employeeId) continue;
      if (!unavailableSpans(u, span).some((x) => overlaps(x, span))) continue;
      found.push({
        at: span.from,
        order: 2,
        conflict: {
          code: 'SHIFT_UNAVAILABLE',
          shiftId: shift.id,
          unavailableId: u.id,
          employeeId: shift.employeeId,
          message: `${name} cannot work ${describeUnavailable(u)} (shift ${dayLabel(shift.date)} ${clock(shift.start)}–${clock(shift.end)})`,
        },
      });
    }
  });
  return found
    .sort(
      (a, b) =>
        a.at - b.at ||
        a.conflict.shiftId.localeCompare(b.conflict.shiftId) ||
        a.order - b.order ||
        (a.conflict.otherShiftId ?? a.conflict.unavailableId ?? '').localeCompare(
          b.conflict.otherShiftId ?? b.conflict.unavailableId ?? '',
        ),
    )
    .map((f) => f.conflict);
}
