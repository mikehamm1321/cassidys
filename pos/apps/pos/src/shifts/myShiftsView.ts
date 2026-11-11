import type { MyPlannedShifts } from '@cassidys/contracts';
import { CALIFORNIA_LABOR, addDays, weekOf } from '@cassidys/domain';

type Shift = MyPlannedShifts['shifts'][number];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A local "YYYY-MM-DD" read as a calendar date, never shifted by the terminal's time zone. */
function calendar(date: string): Date {
  return new Date(`${date}T12:00:00Z`);
}

/** "2026-11-10" → "Nov 10". */
export function monthDay(date: string): string {
  const d = calendar(date);
  return `${MONTHS[d.getUTCMonth()] ?? ''} ${String(d.getUTCDate())}`;
}

/** "2026-11-10" → "Tuesday, Nov 10". */
export function dayLabel(date: string): string {
  return `${WEEKDAYS[calendar(date).getUTCDay()] ?? ''}, ${monthDay(date)}`;
}

/** "17:30" → "5:30 PM", "09:00" → "9 AM", "00:00" → "12 AM". */
export function clock12(time: string): string {
  const [h = 0, m = 0] = time.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour)}${m === 0 ? '' : `:${String(m).padStart(2, '0')}`} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "5 PM to 1 AM (ends next day)". */
export function timesLabel(shift: Pick<Shift, 'start' | 'end' | 'overnight'>): string {
  return `${clock12(shift.start)} to ${clock12(shift.end)}${shift.overnight ? ' (ends next day)' : ''}`;
}

export interface ShiftDay {
  date: string;
  label: string;
  today: boolean;
  shifts: Shift[];
}
export interface ShiftWeek {
  weekStart: string;
  /** "This week", "Next week" or "Week of Nov 22", with the dates it covers. */
  label: string;
  days: ShiftDay[];
}

/**
 * The person's shifts grouped by the shop's workweek (Sunday to Saturday, the same weeks
 * the manager plans and publishes), then by day, each in time order. `from` is the hub's
 * business date: today for the shop, so a shift after midnight still counts as tonight's.
 */
export function groupShifts(mine: MyPlannedShifts): ShiftWeek[] {
  const startsOn = CALIFORNIA_LABOR.workweekStartsOn;
  const thisWeek = weekOf(mine.from, startsOn);
  const nextWeek = addDays(thisWeek, 7);
  const sorted = [...mine.shifts].sort((a, b) =>
    a.date === b.date ? a.start.localeCompare(b.start) : a.date.localeCompare(b.date),
  );
  const weeks: ShiftWeek[] = [];
  for (const shift of sorted) {
    const weekStart = weekOf(shift.date, startsOn);
    let week = weeks.at(-1);
    if (week?.weekStart !== weekStart) {
      const name =
        weekStart === thisWeek
          ? 'This week'
          : weekStart === nextWeek
            ? 'Next week'
            : `Week of ${monthDay(weekStart)}`;
      week = {
        weekStart,
        label: `${name} · ${monthDay(weekStart)} to ${monthDay(addDays(weekStart, 6))}`,
        days: [],
      };
      weeks.push(week);
    }
    let day = week.days.at(-1);
    if (day?.date !== shift.date) {
      day = {
        date: shift.date,
        label: dayLabel(shift.date),
        today: shift.date === mine.from,
        shifts: [],
      };
      week.days.push(day);
    }
    day.shifts.push(shift);
  }
  return weeks;
}
