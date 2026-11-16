/**
 * Small pure helpers for the evidence bundle: reading times, cleaning control characters,
 * shortening one line with a mark, and fitting a list of lines into a size cap at line
 * boundaries. Nothing here logs or throws with the text it is given.
 */

/** One rendered line, and the cleaned line before it was shortened (the guard checks both). */
export interface Line {
  text: string;
  full?: string;
}

export const CUT_MARK = ' (cut)';

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * An ISO-8601 date and time ("2026-11-16T19:04:00.000Z", "2026-11-16T11:04:00-08:00"). Without
 * an offset the time is a wall clock time in `timeZone` (UTC when not given). Anything else,
 * including the loose forms `Date.parse` accepts ("1", "yesterday"), is unreadable.
 */
export function readIsoTime(value: unknown, timeZone?: string): number | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const m = ISO.exec(value.trim());
  if (m === null) return undefined;
  const [, y, mo, d, h, mi, s, frac, offset] = m;
  const fields = [y, mo, d, h, mi, s ?? '00'].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const [year, month, day, hour, minute, second] = fields;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59)
    return undefined;
  const millis = frac === undefined ? 0 : Math.floor(Number(`0${frac}`) * 1000);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (!Number.isFinite(wall)) return undefined;
  if (offset === undefined) return timeZone === undefined ? wall : wallClockToUtc(wall, timeZone);
  if (offset === 'Z') return wall;
  const sign = offset.startsWith('-') ? -1 : 1;
  const digits = offset.slice(1).replace(':', '');
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4));
  return wall - sign * minutes * 60_000;
}

/** A time the bundle can show: epoch milliseconds within years 2000 to 2200. */
export function readEpochMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value >= 946_684_800_000 && value <= 7_258_118_400_000 ? Math.trunc(value) : undefined;
}

export function iso(time: number): string {
  return new Date(time).toISOString();
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneOffsetMs(at: number, timeZone: string): number {
  let f = zoneFormatters.get(timeZone);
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
    zoneFormatters.set(timeZone, f);
  }
  const parts = f.formatToParts(new Date(at));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - (at - (at % 1000));
}

/** A wall clock time in `timeZone` as epoch ms (two passes settle a DST change). */
function wallClockToUtc(wall: number, timeZone: string): number | undefined {
  try {
    let at = wall - zoneOffsetMs(wall, timeZone);
    at = wall - zoneOffsetMs(at, timeZone);
    return at;
  } catch {
    return undefined;
  }
}

/** Whether `timeZone` is a zone this runtime knows. */
export function knownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes terminal colour codes, control characters and invisible format characters, so a
 * phone number split by an escape code or a zero-width space is whole again for the cleaner
 * and the guard. Tabs become spaces, line ends become "\n".
 */
export function stripControls(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      .replace(
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g,
        '',
      )
      .replace(/[\u2028\u2029]/g, '\n')
  );
}

/** One line: line ends become " / ", runs of spaces one space. */
export function flatten(text: string): string {
  return text
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(' / ')
    .replace(/ {2,}/g, ' ');
}

/** Cuts one line to `max` characters, marked; never splits a surrogate pair. */
export function shorten(text: string, max: number): Line {
  if (text.length <= max) return { text };
  let end = Math.max(0, max - CUT_MARK.length);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: `${text.slice(0, end)}${CUT_MARK}`, full: text };
}

export function joinedLength(lines: readonly Line[]): number {
  if (lines.length === 0) return 0;
  return lines.reduce((sum, line) => sum + line.text.length, 0) + lines.length - 1;
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const cutMark = (dropped: number) => `(cut: ${plural(dropped, 'more line')})`;

/**
 * Keeps the first lines that fit in `cap` characters (joined by "\n") and ends with a mark
 * saying how many were cut. Whole lines only. `cap` must leave room for the mark (callers
 * keep caps at 120 or more).
 */
export function fitLines(lines: readonly Line[], cap: number): { lines: Line[]; cut: boolean } {
  if (joinedLength(lines) <= cap) return { lines: [...lines], cut: false };
  const kept: Line[] = [];
  let used = 0;
  for (const [i, line] of lines.entries()) {
    const mark = cutMark(lines.length - i - 1);
    const next = used + (kept.length > 0 ? 1 : 0) + line.text.length;
    if (next + 1 + mark.length > cap) break;
    kept.push(line);
    used = next;
  }
  kept.push({ text: cutMark(lines.length - kept.length) });
  return { lines: kept, cut: true };
}

/** "4 minutes", "2 hours 5 minutes", "less than a minute". */
export function durationWords(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? plural(hours, 'hour') : `${plural(hours, 'hour')} ${plural(rest, 'minute')}`;
}

/** "42 s", "12 min", "2 h 3 min". */
export function uptimeWords(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

/** Plain-object check for parsed JSON and unknown inputs. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property only (a parsed `__proto__` key is never followed). */
export function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
