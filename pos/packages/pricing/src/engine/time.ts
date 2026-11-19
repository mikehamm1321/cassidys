import type { DayOfWeek } from '@cassidys/contracts';

/** The parts of `ctx.at` the menu rules care about, in the location's time zone. */
export interface LocalParts {
  day: DayOfWeek;
  /** HH:MM, 24-hour. */
  time: string;
  /** YYYY-MM-DD. */
  date: string;
}

const DAYS: Record<string, DayOfWeek> = {
  Mon: 'MON',
  Tue: 'TUE',
  Wed: 'WED',
  Thu: 'THU',
  Fri: 'FRI',
  Sat: 'SAT',
  Sun: 'SUN',
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/**
 * Deterministic conversion of an instant to local day/time/date. Pure: the
 * instant comes from the caller (`ctx.at`); nothing here reads a clock.
 * Throws RangeError for an unknown time zone, which the API turns into a
 * configuration error rather than a quote error.
 */
export function localParts(atIso: string, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(atIso));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  const day = DAYS[get('weekday')];
  if (day === undefined) throw new RangeError(`Cannot resolve weekday for ${atIso} in ${timeZone}`);
  return {
    day,
    time: `${get('hour')}:${get('minute')}`,
    date: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

/**
 * Is `time` within [start, end)? A window whose end is before its start wraps
 * past midnight (22:00–02:00). Missing bounds mean unbounded on that side.
 */
export function inTimeWindow(time: string, start?: string, end?: string): boolean {
  if (start === undefined && end === undefined) return true;
  if (start !== undefined && end !== undefined && end < start) {
    return time >= start || time < end;
  }
  if (start !== undefined && time < start) return false;
  if (end !== undefined && time >= end) return false;
  return true;
}

export function inDateRange(date: string, startDate?: string, endDate?: string): boolean {
  if (startDate !== undefined && date < startDate) return false;
  if (endDate !== undefined && date > endDate) return false;
  return true;
}

export function onDay(day: DayOfWeek, days?: readonly DayOfWeek[]): boolean {
  return days === undefined || days.length === 0 || days.includes(day);
}

const DAY_ORDER: DayOfWeek[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

export function previousDay(day: DayOfWeek): DayOfWeek {
  return DAY_ORDER[(DAY_ORDER.indexOf(day) + 6) % 7] ?? day;
}

/**
 * Is the local moment inside a rule's days × time window? A window that
 * runs past midnight (22:00–02:00 on FRI/SAT) also covers the small hours
 * of the following day (Sunday 01:30), which is how pizza places think.
 * The small hours of a listed day itself belong to the night before (Friday
 * 01:00 is Thursday night), as in `isStoreOpen`.
 */
export function inDailyWindow(
  local: LocalParts,
  days?: readonly DayOfWeek[],
  start?: string,
  end?: string,
): boolean {
  const overnight = start !== undefined && end !== undefined && end < start;
  if (!overnight) return onDay(local.day, days) && inTimeWindow(local.time, start, end);
  if (local.time >= start) return onDay(local.day, days);
  return local.time < end && onDay(previousDay(local.day), days);
}
