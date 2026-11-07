/**
 * `<input type="datetime-local">` yields wall-clock text ("2026-11-06T17:30")
 * with no zone. The hub wants ISO 8601 with an offset, so the browser's offset
 * for that instant (DST-correct) is appended. Returns undefined for text the
 * browser could not parse.
 */
export function datetimeLocalToIso(value: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (match === null) return undefined;
  const [, date, hours, minutes, seconds = '00'] = match;
  const local = new Date(`${date}T${hours}:${minutes}:${seconds}`);
  if (Number.isNaN(local.getTime())) return undefined;
  const offsetMinutes = -local.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date}T${hours}:${minutes}:${seconds}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The earliest value the picker offers: now, to the minute, as datetime-local text. */
export function nowAsDatetimeLocal(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}`
  );
}
