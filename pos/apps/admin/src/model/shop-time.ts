/**
 * The shop's clock, not this computer's (DAILY_CLOSE.md: "Use the location's time zone and
 * business-day cutoff"). The hub keeps the location's time zone and cutoff and tells the back
 * office through GET /v1/health (`location.timeZone`, `location.businessDayCutoff`); every
 * date and time the back office shows or reads goes through here, so a PC set to another zone
 * shows the same day as Daily close.
 *
 * The functions take the zone as an argument and never read the PC's zone. Dates are
 * "YYYY-MM-DD", wall-clock times "YYYY-MM-DDTHH:mm" (what a datetime-local input holds).
 */

export interface ShopTime {
  /** IANA zone, e.g. "America/Los_Angeles". */
  timeZone: string;
  /** "HH:MM" on the shop's clock; a business day runs from one cutoff to the next. */
  businessDayCutoff: string;
  /** The shop's name, for printed headers; empty until the hub says. */
  name: string;
}

/**
 * Until the hub answers: the same defaults the hub itself starts with (apps/api app.ts,
 * Q-14's 04:00 cutoff). The PC's zone is never a fallback.
 */
export const DEFAULT_SHOP_TIME: ShopTime = {
  timeZone: 'America/Los_Angeles',
  businessDayCutoff: '04:00',
  name: '',
};

export type Instant = Date | string | number;

const toMs = (instant: Instant): number =>
  instant instanceof Date
    ? instant.getTime()
    : typeof instant === 'number'
      ? instant
      : Date.parse(instant);

interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

/** The shop's wall clock at an instant. */
function wallAt(ms: number, timeZone: string): Wall {
  const out: Record<string, number> = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out['year'] ?? 1970,
    month: out['month'] ?? 1,
    day: out['day'] ?? 1,
    // Some engines say 24 for midnight even with h23.
    hour: (out['hour'] ?? 0) % 24,
    minute: out['minute'] ?? 0,
    second: out['second'] ?? 0,
  };
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const dateText = (w: Wall) => `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
const wallText = (w: Wall) => `${dateText(w)}T${pad(w.hour)}:${pad(w.minute)}`;

/** Milliseconds the zone is ahead of UTC at an instant (negative west of Greenwich). */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallAt(ms, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The shop's calendar date at an instant. */
export function shopDateOf(instant: Instant, timeZone: string): string {
  return dateText(wallAt(toMs(instant), timeZone));
}

/** A date `days` earlier or later (calendar arithmetic, no zone involved). */
export function addDaysTo(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The business date an instant belongs to: the shop's calendar date, or the day before when
 * the shop's clock reads earlier than the cutoff (1 AM Saturday is Friday). Compares wall
 * clock to wall clock, so the 23- and 25-hour days around a clock change need no special case.
 */
export function businessDayOf(instant: Instant, timeZone: string, cutoff: string): string {
  const w = wallAt(toMs(instant), timeZone);
  const now = `${pad(w.hour)}:${pad(w.minute)}`;
  const date = dateText(w);
  return now < cutoff.slice(0, 5) ? addDaysTo(date, -1) : date;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string, kind: string, options: Intl.DateTimeFormatOptions) {
  const key = `${timeZone}|${kind}`;
  let f = formatters.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', { ...options, timeZone });
    formatters.set(key, f);
  }
  return f;
}

// ICU puts a narrow no-break space before AM/PM; a plain space reads and matches the same.
const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, ' ');

/** "6:05 PM" on the shop's clock. */
export function formatShopTime(instant: Instant, timeZone: string): string {
  return plain(
    formatter(timeZone, 'time', { hour: 'numeric', minute: '2-digit' }).format(toMs(instant)),
  );
}

/** "Nov 9, 2026, 6:05 PM" on the shop's clock. */
export function formatShopDateTime(instant: Instant, timeZone: string): string {
  return plain(
    formatter(timeZone, 'datetime', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(toMs(instant)),
  );
}

/** "Mon 6:05 PM" on the shop's clock. */
export function formatShopDayTime(instant: Instant, timeZone: string): string {
  return plain(
    formatter(timeZone, 'daytime', { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(
      toMs(instant),
    ),
  );
}

/** "Nov 14" for a business date "2026-11-14" (a calendar date: no zone involved). */
export function formatBusinessDate(date: string): string {
  const ms = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(ms)) return date;
  return formatter('UTC', 'monthday', { month: 'short', day: 'numeric' }).format(ms);
}

/** "Fri" for a business date "2026-11-13". */
export function formatBusinessWeekday(date: string): string {
  const ms = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(ms)) return date;
  return formatter('UTC', 'weekday', { weekday: 'short' }).format(ms);
}

/** "4 AM", "4:30 AM", "12 PM" for a "HH:MM" cutoff. */
export function formatCutoff(cutoff: string): string {
  const [h = 0, m = 0] = cutoff.split(':').map(Number);
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${String(twelve)}${m === 0 ? '' : `:${pad(m)}`} ${h < 12 ? 'AM' : 'PM'}`;
}

/** An instant as the shop's wall clock, "YYYY-MM-DDTHH:mm" (for a datetime-local input). */
export function shopWallTimeOf(instant: Instant, timeZone: string): string {
  return wallText(wallAt(toMs(instant), timeZone));
}

/**
 * What a wall-clock time typed for the shop means:
 * - `ok`: one instant.
 * - `repeated`: the clock was turned back and the time happened twice (fall back): both.
 * - `skipped`: the clock was turned forward over it (spring forward): it never happened;
 *   `after` is the same distance past the jump, as a clock that missed the change would read.
 * - `invalid`: not "YYYY-MM-DDTHH:mm".
 */
export type WallTimeReading =
  | { kind: 'ok'; instant: string }
  | { kind: 'repeated'; earlier: string; later: string }
  | { kind: 'skipped'; after: string }
  | { kind: 'invalid' };

export function readShopWallTime(wall: string, timeZone: string): WallTimeReading {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(wall.trim());
  if (m === null) return { kind: 'invalid' };
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return { kind: 'invalid' };
  }
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  const target = wallText({ year, month, day, hour, minute, second: 0 });
  if (wallText(wallAt(asUtc, 'UTC')) !== target) return { kind: 'invalid' }; // e.g. 31 Feb
  // Every offset in force within a day either side; each gives a candidate instant.
  const offsets = new Set(
    [-36, -24, -12, 0, 12, 24, 36].map((h) => offsetAt(asUtc + h * 3_600_000, timeZone)),
  );
  const hits = [...offsets]
    .map((off) => asUtc - off)
    .filter((ms) => wallText(wallAt(ms, timeZone)) === target)
    .sort((a, b) => a - b);
  const unique = [...new Set(hits)];
  const iso = (ms: number) => new Date(ms).toISOString();
  if (unique.length === 1) return { kind: 'ok', instant: iso(unique[0] ?? 0) };
  if (unique.length >= 2) {
    return { kind: 'repeated', earlier: iso(unique[0] ?? 0), later: iso(unique.at(-1) ?? 0) };
  }
  // Skipped: read it with the offset from before the jump, which lands past the jump.
  const before = offsetAt(asUtc - 12 * 3_600_000, timeZone);
  return { kind: 'skipped', after: iso(asUtc - before) };
}

/**
 * A wall-clock time typed for the shop as one instant (ISO, UTC). A repeated time is the
 * first of the two (the clock had not been turned back yet), a skipped time the moment the
 * same distance past the jump (2:30 on a spring-forward night is 3:30). `undefined` for text
 * that is not a time.
 */
export function shopWallTimeToInstant(wall: string, timeZone: string): string | undefined {
  const r = readShopWallTime(wall, timeZone);
  switch (r.kind) {
    case 'ok':
      return r.instant;
    case 'repeated':
      return r.earlier;
    case 'skipped':
      return r.after;
    case 'invalid':
      return undefined;
  }
}

/**
 * What to say under a typed wall-clock time when the clocks change that night, or nothing:
 * - skipped (spring forward): "This time does not exist on this day: clocks went forward at
 *   2:00 AM. It will be saved as 3:30 AM."
 * - repeated (fall back): "This time happens twice on this day. It will be saved as the first
 *   one."
 * Says what `shopWallTimeToInstant` will do, so nothing is chosen silently.
 */
export function wallTimeNote(wall: string, timeZone: string): string | undefined {
  const r = readShopWallTime(wall, timeZone);
  if (r.kind === 'repeated')
    return 'This time happens twice on this day. It will be saved as the first one.';
  if (r.kind !== 'skipped') return undefined;
  const after = Date.parse(r.after);
  const newOffset = offsetAt(after, timeZone);
  // The moment the clocks changed: the last instant still on the old offset, found by
  // halving a day-long window (whole seconds; zone changes fall on whole minutes).
  let lo = after - 24 * 3_600_000; // old offset
  let hi = after; // new offset
  if (offsetAt(lo, timeZone) === newOffset) return undefined;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offsetAt(mid, timeZone) === newOffset) hi = mid;
    else lo = mid;
  }
  const oldOffset = offsetAt(lo, timeZone);
  // The old clock's reading at the change ("2:00 AM"), and what will be saved ("3:30 AM").
  const jumpedAt = formatShopTime(hi + oldOffset, 'UTC');
  return `This time does not exist on this day: clocks went forward at ${jumpedAt}. It will be saved as ${formatShopTime(after, timeZone)}.`;
}

// ---- The shop's zone as the hub reported it -------------------------------------------
// One value for the whole back office: read once from the hub, kept here, so helpers that
// are called outside React (and screens that do not ask) use the same zone.

let current: ShopTime = DEFAULT_SHOP_TIME;
const listeners = new Set<() => void>();

export function getShopTime(): ShopTime {
  return current;
}

/** Store what the hub said; fields it did not send keep their value. */
export function setShopTime(next: Partial<ShopTime>): void {
  const merged: ShopTime = {
    timeZone: validZone(next.timeZone) ? next.timeZone : current.timeZone,
    businessDayCutoff:
      next.businessDayCutoff !== undefined && /^\d{2}:\d{2}/.test(next.businessDayCutoff)
        ? next.businessDayCutoff.slice(0, 5)
        : current.businessDayCutoff,
    name: next.name ?? current.name,
  };
  if (
    merged.timeZone === current.timeZone &&
    merged.businessDayCutoff === current.businessDayCutoff &&
    merged.name === current.name
  )
    return;
  current = merged;
  for (const l of listeners) l();
}

/** Back to the defaults (tests). */
export function resetShopTime(): void {
  current = DEFAULT_SHOP_TIME;
  for (const l of listeners) l();
}

export function subscribeShopTime(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function validZone(zone: string | undefined): zone is string {
  if (zone === undefined || zone === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
