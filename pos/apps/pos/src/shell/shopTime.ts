/**
 * Times on the POS follow the shop, not the terminal. A terminal whose Windows clock zone is
 * wrong would otherwise show a different "Due" time on dispatch than on the orders board.
 *
 * The hub gives a zone on orders (`scheduleTimeZone`, the promise's `timeZone`). A screen
 * that has no zone of its own (dispatch, card attention, the time clock, the caller list)
 * uses the last zone the hub gave this terminal, and only when the hub has given none at
 * all does it use the device's own zone. Display only: never a key, never sent to the hub.
 */

type Instant = string | number | Date;

let remembered: string | undefined;

function usable(zone: string | undefined): string | undefined {
  if (zone === undefined || zone === '') return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** Called wherever the hub's orders arrive with a zone, so every other screen can use it. */
export function rememberShopTimeZone(zone: string | undefined): void {
  const ok = usable(zone);
  if (ok !== undefined) remembered = ok;
}

/** The zone to format in: the one given, else the hub's last, else undefined (device). */
export function shopTimeZone(zone?: string): string | undefined {
  return usable(zone) ?? remembered;
}

/** Test hook: forget the remembered zone. */
export function forgetShopTimeZone(): void {
  remembered = undefined;
}

const toDate = (instant: Instant): Date => (instant instanceof Date ? instant : new Date(instant));

/** "2:30 PM", or "" for an unreadable instant. */
export function formatShopTime(instant: Instant, zone?: string): string {
  const d = toDate(instant);
  if (Number.isNaN(d.getTime())) return '';
  const timeZone = shopTimeZone(zone);
  return d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone === undefined ? {} : { timeZone }),
  });
}

/** "Nov 14, 2:30 PM", or "" for an unreadable instant. */
export function formatShopDateTime(instant: Instant, zone?: string): string {
  const d = toDate(instant);
  if (Number.isNaN(d.getTime())) return '';
  const timeZone = shopTimeZone(zone);
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone === undefined ? {} : { timeZone }),
  });
}
