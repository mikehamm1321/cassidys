import { addDays } from '../../api/reports';

/** A range of business dates, "2026-11-23" to "2026-11-29" (both ends included). */
export interface DateRange {
  from: string;
  to: string;
}

export interface Preset extends DateRange {
  label: string;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written "YYYY-MM-DD". */
export function isBusinessDate(text: string): boolean {
  const m = DATE.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d, 12));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

/** 0 for Monday through 6 for Sunday (the week the shop thinks in). */
function mondayIndex(date: string): number {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return (day + 6) % 7;
}

/** The Monday-to-Sunday week before the one `today` is in. */
export function lastWeek(today: string): DateRange {
  const thisMonday = addDays(today, -mondayIndex(today));
  return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1) };
}

/** The whole calendar month before the one `today` is in. */
export function lastMonth(today: string): DateRange {
  const firstOfThisMonth = `${today.slice(0, 8)}01`;
  const to = addDays(firstOfThisMonth, -1);
  return { from: `${to.slice(0, 8)}01`, to };
}

/** The first of `today`'s month to `today`. */
export function thisMonth(today: string): DateRange {
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/** The quick ranges, in the order the date bar shows them. */
export function presetsFor(today: string): Preset[] {
  return [
    { label: 'Today', from: today, to: today },
    { label: 'Yesterday', from: addDays(today, -1), to: addDays(today, -1) },
    { label: 'Last 7 days', from: addDays(today, -6), to: today },
    { label: 'Last week', ...lastWeek(today) },
    { label: 'This month', ...thisMonth(today) },
    { label: 'Last month', ...lastMonth(today) },
  ];
}

function dayPart(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()] ?? ''} ${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? ''}`;
}

/**
 * The range in plain words: "Mon 23 Nov – Sun 29 Nov 2026", or "Sun 29 Nov 2026" for one day.
 * The year goes on both ends when the range crosses a new year.
 */
export function describeRange(from: string, to: string): string {
  if (!isBusinessDate(from) || !isBusinessDate(to)) return '';
  const yearOf = (date: string) => date.slice(0, 4);
  if (from === to) return `${dayPart(from)} ${yearOf(from)}`;
  return yearOf(from) === yearOf(to)
    ? `${dayPart(from)} – ${dayPart(to)} ${yearOf(to)}`
    : `${dayPart(from)} ${yearOf(from)} – ${dayPart(to)} ${yearOf(to)}`;
}
