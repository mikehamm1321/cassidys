import {
  STAFFING_MIN_HISTORY_DAYS,
  type MenuDocument,
  type StaffingDay,
  type StaffingHour,
  type StaffingSettings,
} from '@cassidys/contracts';
import { minutesOfDay, plannedMinutes } from './shift-plan';

/**
 * M9-T11 staffing suggestions (pure). From the orders of past same weekdays, per local hour:
 * the typical load is the median of those days, so one freak day does not move it; the
 * suggestion is max(minimumStaff, ceil(typical ÷ ordersPerPersonHour)) while the shop is
 * open and 0 outside its hours. With fewer than 3 past days nothing is suggested. Every
 * number carries its reason in words. The manager decides: this never makes a shift.
 *
 * Everything is wall-clock local time, as in shift planning. A business day runs from its
 * cutoff hour (4 AM by default) to the same hour the next morning, so 12 AM to 3 AM belong
 * to the evening before.
 */

/** The shop's opening hours, as on the published menu (MON … SUN; close before open passes midnight). */
export type StoreHours = MenuDocument['hours'];

export interface StaffingHistoryDay {
  /** The past business date. */
  date: string;
  /** Orders sent per local clock hour, index 0 to 23. */
  ordersByHour: readonly number[];
}

export interface StaffingDayInput {
  /** The business date being planned. */
  date: string;
  /** How many past same weekdays were looked at. */
  daysLooked: number;
  /** The past same weekdays that had orders, newest first. */
  history: readonly StaffingHistoryDay[];
}

/** A planned shift (draft or published); only the person's id, to count each person once. */
export interface StaffingShift {
  employeeId: string;
  date: string;
  start: string;
  end: string;
}

const DAY = 24 * 60;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PLURAL = [
  'Sundays',
  'Mondays',
  'Tuesdays',
  'Wednesdays',
  'Thursdays',
  'Fridays',
  'Saturdays',
];
const MENU_DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

function dayNumber(date: string): number {
  const m = DATE.exec(date);
  if (m === null) throw new RangeError(`Not a date: ${date}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
}

function weekdayOfDay(day: number): number {
  // 1970-01-01 was a Thursday.
  return (((day + 4) % 7) + 7) % 7;
}

export function weekdayOfDate(date: string): number {
  return weekdayOfDay(dayNumber(date));
}

/**
 * The median, taking the lower middle value for an even count, so the typical load is
 * always an order count one of those days really had (18, 20, 22, 23, 25, 31 → 22).
 */
export function typicalLoad(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

interface Span {
  from: number;
  to: number;
}

/** The open ranges of one calendar day (as day-number minutes), with last night's spill. */
function openSpans(hours: StoreHours, day: number): Span[] {
  const spans: Span[] = [];
  for (const offset of [-1, 0]) {
    const d = day + offset;
    for (const r of hours[MENU_DAYS[weekdayOfDay(d)] ?? 'SUN'] ?? []) {
      const open = minutesOfDay(r.open);
      const close = minutesOfDay(r.close);
      if (open === close) continue; // an empty range, as the menu's hours read it
      const from = d * DAY + open;
      spans.push({ from, to: close > open ? d * DAY + close : (d + 1) * DAY + close });
    }
  }
  return spans;
}

const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));

/** Minutes covered by the union of some spans. */
function coveredMinutes(spans: readonly Span[]): number {
  let total = 0;
  let end = -Infinity;
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const from = Math.max(s.from, end);
    if (s.to > from) total += s.to - from;
    end = Math.max(end, s.to);
  }
  return total;
}

/** "6 PM", "12 AM". */
function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(h)} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** The hours of a business day in order, from the cutoff hour round to the hour before it. */
export function businessDayHours(cutoff: string): number[] {
  const first = Math.floor(minutesOfDay(cutoff.slice(0, 5)) / 60);
  return Array.from({ length: 24 }, (_, i) => (first + i) % 24);
}

/**
 * The staffing table for each day being planned. `shifts` may hold shifts of the days
 * around (a closing shift from the evening before reaches into the morning); each person
 * counts once per hour, as planned for the whole hour or only part of it.
 */
export function suggestStaffing(input: {
  days: readonly StaffingDayInput[];
  hours: StoreHours;
  /** The business day cutoff, "HH:MM". */
  cutoff: string;
  settings: StaffingSettings;
  shifts: readonly StaffingShift[];
}): StaffingDay[] {
  const { settings } = input;
  const hoursKnown = Object.keys(input.hours).length > 0;
  const order = businessDayHours(input.cutoff);
  const firstHour = order[0] ?? 0;
  const shiftSpans = input.shifts.map((s) => {
    const from = dayNumber(s.date) * DAY + minutesOfDay(s.start);
    return { employeeId: s.employeeId, span: { from, to: from + plannedMinutes(s.start, s.end) } };
  });

  return input.days.map((day) => {
    const weekday = weekdayOfDate(day.date);
    const name = SHORT[weekday] ?? '';
    const plural = PLURAL[weekday] ?? 'days';
    const used = day.history.length;
    const enoughHistory = used >= STAFFING_MIN_HISTORY_DAYS;
    const base = dayNumber(day.date);
    const history = `${String(used)} ${used === 1 ? plural.slice(0, -1) : plural}`;

    const hours = order.map((hour): StaffingHour => {
      const afterMidnight = hour < firstHour;
      const calendarDay = afterMidnight ? base + 1 : base;
      const slot = { from: calendarDay * DAY + hour * 60, to: calendarDay * DAY + hour * 60 + 60 };
      const label = `${name} ${hourLabel(hour)}${afterMidnight ? ' (after midnight)' : ''}`;

      // Each person once: the minutes of the hour their shifts cover together (two
      // overlapping shifts of one person are not two people).
      const pieces = new Map<string, Span[]>();
      for (const s of shiftSpans) {
        if (overlap(s.span, slot) === 0) continue;
        const clipped = {
          from: Math.max(s.span.from, slot.from),
          to: Math.min(s.span.to, slot.to),
        };
        pieces.set(s.employeeId, [...(pieces.get(s.employeeId) ?? []), clipped]);
      }
      let planned = 0;
      let partlyPlanned = 0;
      for (const spans of pieces.values()) {
        if (coveredMinutes(spans) >= 60) planned++;
        else partlyPlanned++;
      }

      const samples = day.history.map((h) => h.ordersByHour[hour] ?? 0);
      const typical = typicalLoad(samples);
      const open = hoursKnown
        ? openSpans(input.hours, calendarDay).some((s) => overlap(s, slot) > 0)
        : typical > 0;

      if (!enoughHistory)
        return {
          hour,
          afterMidnight,
          open,
          typicalOrders: null,
          suggested: null,
          planned,
          partlyPlanned,
          difference: null,
          explanation: `${label}: not enough history (${history} with orders, ${String(STAFFING_MIN_HISTORY_DAYS)} needed), so nothing is suggested`,
        };

      let suggested: number;
      let explanation: string;
      if (!open) {
        suggested = 0;
        explanation = hoursKnown
          ? `${label}: the shop is closed, so 0`
          : `${label}: no shop hours are set and a typical ${plural.slice(0, -1)} has no orders at this hour, so 0`;
      } else {
        const needed = Math.ceil(typical / settings.ordersPerPersonHour);
        suggested = Math.max(settings.minimumStaff, needed);
        const list = [...samples].sort((a, b) => a - b).join(', ');
        explanation = `${label}: typical ${String(typical)} ${typical === 1 ? 'order' : 'orders'} over ${history} (${list}) ÷ ${String(settings.ordersPerPersonHour)} per person = ${String(needed)}`;
        if (suggested > needed)
          explanation += `, raised to the minimum of ${String(settings.minimumStaff)}`;
      }
      return {
        hour,
        afterMidnight,
        open,
        typicalOrders: typical,
        suggested,
        planned,
        partlyPlanned,
        difference: planned - suggested,
        explanation,
      };
    });

    const looked = `the last ${String(day.daysLooked)} ${day.daysLooked === 1 ? plural.slice(0, -1) : plural}`;
    const note = enoughHistory
      ? used < day.daysLooked
        ? `Based on ${history} with orders out of ${looked}.`
        : null
      : `Not enough history: ${history} with orders out of ${looked} (${String(STAFFING_MIN_HISTORY_DAYS)} needed). Nothing is suggested for this day.`;
    return {
      date: day.date,
      weekday,
      enoughHistory,
      daysLooked: day.daysLooked,
      historyDates: day.history.map((h) => h.date),
      note,
      hours,
    };
  });
}
