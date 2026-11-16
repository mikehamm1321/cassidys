/**
 * Times on the POS follow the shop, not the terminal. A terminal whose Windows clock zone is
 * wrong would otherwise show a different "Due" time on dispatch than on the orders board.
 *
 * The hub gives its zone on every health answer (`location.timeZone`, read from the first
 * probe on) and on orders (`scheduleTimeZone`, the promise's `timeZone`). A screen that has
 * no zone of its own (dispatch, card attention, the time clock, the caller list) uses the
 * last zone the hub gave this terminal, and only when the hub has given none at all does it
 * use the device's own zone. Display only: never a key, never sent to the hub.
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

/** The shop's business-day cutoff as the hub said it ("04:00"), or undefined: not heard yet. */
let rememberedCutoff: string | undefined;

/** The hub's default cutoff, until the hub says otherwise (BLUEPRINT §8.2, Q-14). */
export const DEFAULT_BUSINESS_DAY_CUTOFF = '04:00';

/**
 * Backlog 14: the shop's zone and business-day cutoff from the hub's health answer
 * (`location.timeZone`, `location.businessDayCutoff`), which every terminal asks from its
 * first second, so no screen waits for an order to learn the zone. Anything unreadable is
 * ignored and what was known stays.
 */
export function rememberShopLocation(location: unknown): void {
  if (typeof location !== 'object' || location === null) return;
  const { timeZone, businessDayCutoff } = location as {
    timeZone?: unknown;
    businessDayCutoff?: unknown;
  };
  if (typeof timeZone === 'string') rememberShopTimeZone(timeZone);
  // "HH:MM", or "HH:MM:SS" as the database keeps it.
  if (typeof businessDayCutoff === 'string') {
    const match = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/.exec(businessDayCutoff);
    if (match) rememberedCutoff = `${match[1] ?? ''}:${match[2] ?? ''}`;
  }
}

/** The shop's business-day cutoff, "HH:MM" in the shop's zone. */
export function shopBusinessDayCutoff(): string {
  return rememberedCutoff ?? DEFAULT_BUSINESS_DAY_CUTOFF;
}

/** Test hook: forget the remembered zone (and cutoff). */
export function forgetShopTimeZone(): void {
  remembered = undefined;
  rememberedCutoff = undefined;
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
