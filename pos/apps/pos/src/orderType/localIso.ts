import { localDateTime } from '@cassidys/domain';

/** What a typed date and time means in the shop's zone. */
export type ShopInstant =
  | {
      ok: true;
      /** ISO 8601 with the shop's offset at that instant. */
      iso: string;
      /** The time comes twice that night (the clocks go back): the first one is used. */
      repeated: boolean;
    }
  /** `gap`: the clocks skip that time (they go forward); `invalid`: not a date and time. */
  | { ok: false; reason: 'gap' | 'invalid' };

const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** The terminal's own zone, only while the hub has not named the shop's. */
function deviceZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The wall clock at `instant` in `timeZone`, as epoch milliseconds "in UTC", to the minute. */
function wallClock(instant: number, timeZone: string): number {
  const { date, time } = localDateTime(new Date(instant), timeZone);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  // Some engines write midnight as "24".
  return Date.UTC(y, m - 1, d, hh % 24, mm);
}

/**
 * `<input type="datetime-local">` yields wall-clock text ("2026-11-06T17:30") with no zone.
 * It is read as the shop's clock (`timeZone`, from the hub; the terminal's own zone only when
 * none is known) and given the shop's offset for that instant. A time the clocks skip is
 * refused rather than moved an hour (A5-02); one that comes twice takes the first.
 */
export function datetimeLocalToIso(value: string, timeZone?: string): ShopInstant {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (match === null) return { ok: false, reason: 'invalid' };
  const [y, mo, d, h, mi, s] = match
    .slice(1)
    .map((part: string | undefined) => Number(part ?? '0')) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(wanted);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    s > 59
  )
    return { ok: false, reason: 'invalid' };

  const zone = timeZone ?? deviceZone();
  // The offsets in force around that day; each gives one candidate instant, kept when the
  // shop's clock reads it back as typed. None: the gap. Two: the repeated hour.
  const offsets = new Set(
    [wanted - DAY, wanted, wanted + DAY].map((at) => wallClock(at, zone) - at),
  );
  const found = [...offsets]
    .map((offset) => wanted - offset)
    .filter((instant) => wallClock(instant, zone) === wanted)
    .sort((a, b) => a - b);
  const instant = found[0];
  if (instant === undefined) return { ok: false, reason: 'gap' };

  const offsetMinutes = Math.round((wanted - instant) / 60_000);
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const iso =
    `${match[1] ?? ''}-${match[2] ?? ''}-${match[3] ?? ''}T${match[4] ?? ''}:${match[5] ?? ''}` +
    `:${pad(s)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { ok: true, iso, repeated: found.length > 1 };
}

/** The earliest value the picker offers: now on the shop's clock, to the minute. */
export function nowAsDatetimeLocal(now = new Date(), timeZone?: string): string {
  const { date, time } = localDateTime(now, timeZone ?? deviceZone());
  const [hh, mm] = time.split(':') as [string, string];
  return `${date}T${pad(Number(hh) % 24)}:${mm}`;
}
