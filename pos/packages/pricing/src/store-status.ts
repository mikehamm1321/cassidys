import { DayOfWeekSchema, type DayOfWeek, type MenuDocument } from '@cassidys/contracts';
import { isStoreOpen } from './engine/rules';
import { inTimeWindow, localParts, previousDay } from './engine/time';

/** Open or closed by the published hours, and when that changes (M7-T08). */
export interface StoreStatus {
  open: boolean;
  /** False when the menu has no hours: the hub then never refuses for the time of day. */
  hoursKnown: boolean;
  /** While open: when the current hours end ("HH:MM", possibly after midnight). */
  closesAt?: string;
  /** While closed: the next opening, `inDays` from today (0 = later today). */
  opensAt?: { day: DayOfWeek; time: string; inDays: number };
}

const WEEK = DayOfWeekSchema.options;
const DAY_NAMES: Record<DayOfWeek, string> = {
  MON: 'Monday',
  TUE: 'Tuesday',
  WED: 'Wednesday',
  THU: 'Thursday',
  FRI: 'Friday',
  SAT: 'Saturday',
  SUN: 'Sunday',
};
const dayAfter = (day: DayOfWeek, n: number): DayOfWeek =>
  WEEK[(WEEK.indexOf(day) + n) % WEEK.length] ?? day;

/**
 * The store's status at `atIso` (M7-T08). Pure, and the same rule the pricing engine
 * refuses orders with (isStoreOpen): open inside a day's range, or in the small hours
 * of a range that ran past midnight; no hours at all means always open.
 */
export function storeStatus(
  hours: MenuDocument['hours'],
  atIso: string,
  timeZone: string,
): StoreStatus {
  if (Object.keys(hours).length === 0) return { open: true, hoursKnown: false };
  const local = localParts(atIso, timeZone);
  if (isStoreOpen(hours, local)) {
    const today = hours[local.day] ?? [];
    let current =
      // As in isStoreOpen: a range past midnight covers its own day from opening on only.
      today.find((r) =>
        r.close < r.open ? local.time >= r.open : inTimeWindow(local.time, r.open, r.close),
      ) ??
      (hours[previousDay(local.day)] ?? []).find((r) => r.close < r.open && local.time < r.close);
    // Back-to-back ranges (11:00–14:00, 14:00–21:00) are one stretch of open hours.
    // Each range at most once: ranges that chain all the way round the clock must end.
    const seen = new Set<typeof current>();
    for (let next = current; next !== undefined && !seen.has(next);) {
      seen.add(next);
      current = next;
      const end = next.close;
      next = today.find((r) => r.open === end);
    }
    return { open: true, hoursKnown: true, ...(current ? { closesAt: current.close } : {}) };
  }
  for (let inDays = 0; inDays < WEEK.length + 1; inDays++) {
    const day = dayAfter(local.day, inDays);
    const ranges = [...(hours[day] ?? [])].sort((a, b) => (a.open < b.open ? -1 : 1));
    const first = inDays === 0 ? ranges.find((r) => r.open > local.time) : ranges[0];
    if (first) return { open: false, hoursKnown: true, opensAt: { day, time: first.open, inDays } };
  }
  return { open: false, hoursKnown: true };
}

/** "21:00" → "9:00 PM", "00:30" → "12:30 AM". */
function clock(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** What the agent reads to the caller about the store's hours. */
export function storeMessage(status: StoreStatus): string {
  if (status.open)
    return status.closesAt === undefined
      ? "We're open."
      : `We're open until ${clock(status.closesAt)}.`;
  const next = status.opensAt;
  if (next === undefined) return "We're closed right now.";
  const when =
    next.inDays === 0
      ? 'today'
      : next.inDays === 1
        ? 'tomorrow'
        : next.inDays === 7
          ? `next ${DAY_NAMES[next.day]}`
          : DAY_NAMES[next.day];
  return `We're closed right now. We open ${when} at ${clock(next.time)}.`;
}
