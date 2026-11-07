/**
 * Business date (BLUEPRINT §8.2, Q-14): the calendar day an order belongs to
 * for numbering and reports. Before the location's cutoff (default 04:00
 * local) an order still counts as the previous day, so a 1 a.m. Saturday
 * order lands on Friday's report. Pure: the instant is passed in.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface LocalDateTime {
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM, 24-hour */
  time: string;
}

export function localDateTime(at: Date, timeZone: string): LocalDateTime {
  const parts = formatter(timeZone).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/** Calendar arithmetic on a YYYY-MM-DD string, no time zones involved. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return shifted.toISOString().slice(0, 10);
}

/**
 * `cutoff` is "HH:MM" (or "HH:MM:SS" straight from the database) in the
 * location's local time. Local times before it belong to the previous date.
 */
export function businessDate(at: Date, timeZone: string, cutoff = '04:00'): string {
  const { date, time } = localDateTime(at, timeZone);
  return time < cutoff.slice(0, 5) ? addDays(date, -1) : date;
}
