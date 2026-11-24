import type { DayOfWeek, MenuDocument } from '@cassidys/contracts';

/**
 * R-100 (2026-11-23): the edits the Store hours section makes, as plain functions of the
 * menu document. None changes what it is given.
 *
 * What the hub does with them (packages/pricing): outside the opening hours, and after a
 * day's last-order time, the website and the phone agent are refused; the counter never is.
 * No hours at all means no limit; a day that is not listed, or has no opening, is closed.
 */

type Hours = MenuDocument['hours'];
type LastOrder = MenuDocument['lastOrder'];
type Opening = NonNullable<Hours[DayOfWeek]>[number];

/** The week as the owner says it: Sunday first. */
export const WEEK: readonly { day: DayOfWeek; name: string }[] = [
  { day: 'SUN', name: 'Sunday' },
  { day: 'MON', name: 'Monday' },
  { day: 'TUE', name: 'Tuesday' },
  { day: 'WED', name: 'Wednesday' },
  { day: 'THU', name: 'Thursday' },
  { day: 'FRI', name: 'Friday' },
  { day: 'SAT', name: 'Saturday' },
];

/** What a day starts with when it is opened here: a value to change, not the shop's. */
export const STARTING_HOURS: Opening = { open: '11:00', close: '22:00' };
/** What a second opening starts with (a split day: lunch, then dinner). */
const SECOND_OPENING: Opening = { open: '17:00', close: '22:00' };
/** A day has at most this many openings here. */
export const MAX_OPENINGS = 3;

export const hasHours = (hours: Hours): boolean => Object.keys(hours).length > 0;

/** Hours on: every day starts at the starting hours (hours already there stay). Off: none. */
export function setHoursOn(hours: Hours, on: boolean): Hours {
  if (!on) return {};
  if (hasHours(hours)) return hours;
  return Object.fromEntries(WEEK.map(({ day }) => [day, [{ ...STARTING_HOURS }]]));
}

export function setDayOpen(hours: Hours, day: DayOfWeek, open: boolean): Hours {
  return { ...hours, [day]: open ? [{ ...STARTING_HOURS }] : [] };
}

export function setOpening(
  hours: Hours,
  day: DayOfWeek,
  index: number,
  patch: Partial<Opening>,
): Hours {
  const openings = hours[day] ?? [];
  return { ...hours, [day]: openings.map((o, i) => (i === index ? { ...o, ...patch } : o)) };
}

export function addOpening(hours: Hours, day: DayOfWeek): Hours {
  const openings = hours[day] ?? [];
  if (openings.length >= MAX_OPENINGS) return hours;
  return { ...hours, [day]: [...openings, { ...SECOND_OPENING }] };
}

/** The last opening of a day is not removed: closing the day is the switch. */
export function removeOpening(hours: Hours, day: DayOfWeek, index: number): Hours {
  const openings = hours[day] ?? [];
  if (openings.length <= 1) return hours;
  return { ...hours, [day]: openings.filter((_, i) => i !== index) };
}

/**
 * A day's last-order times. A blank last order removes the day's limit (and its delivery
 * limit with it: alone it means nothing to the hub); a blank delivery time removes only that.
 */
export function setLastOrder(
  lastOrder: LastOrder,
  day: DayOfWeek,
  patch: { allOrders?: string; delivery?: string },
): LastOrder {
  const current = lastOrder[day];
  const allOrders = patch.allOrders ?? current?.allOrders ?? '';
  const delivery = patch.delivery ?? current?.delivery ?? '';
  const { [day]: _removed, ...rest } = lastOrder;
  if (allOrders === '') return rest;
  return { ...rest, [day]: delivery === '' ? { allOrders } : { allOrders, delivery } };
}

/** One night's clock: the small hours (before the 04:00 business day) come after the evening. */
const night = (time: string): string => (time < '04:00' ? `1${time}` : `0${time}`);

/**
 * Things worth a second look, in plain words. Never a refusal: the hub accepts all of these,
 * and each can be meant.
 */
export function hoursNotes(hours: Hours, lastOrder: LastOrder): string[] {
  const notes: string[] = [];
  const known = hasHours(hours);
  for (const { day, name } of WEEK) {
    const openings = hours[day] ?? [];
    for (const o of openings)
      if (o.open !== '' && o.open === o.close)
        notes.push(
          `${name}: an opening starts and ends at ${o.open}, so the shop never opens then.`,
        );
    openings.forEach((a, i) => {
      for (const b of openings.slice(i + 1))
        if (a.open < a.close && b.open < b.close && a.open < b.close && b.open < a.close)
          notes.push(
            `${name}: two openings overlap (${a.open} to ${a.close} and ${b.open} to ${b.close}).`,
          );
    });
    const last = lastOrder[day];
    if (last === undefined) continue;
    if (last.delivery !== undefined && night(last.delivery) > night(last.allOrders))
      notes.push(
        `${name}: the last delivery order (${last.delivery}) is after the last order (${last.allOrders}), so it changes nothing.`,
      );
    if (!known) continue;
    if (openings.length === 0) {
      notes.push(`${name}: a last order is set (${last.allOrders}) but the day is closed.`);
      continue;
    }
    const closing = openings
      .map((o) => o.close)
      .reduce((latest, close) => (night(close) > night(latest) ? close : latest));
    if (night(last.allOrders) > night(closing))
      notes.push(`${name}: the last order (${last.allOrders}) is after closing (${closing}).`);
  }
  return notes;
}
