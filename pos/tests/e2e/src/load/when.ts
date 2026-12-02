/** Shop-zone date arithmetic for choosing the rush's Friday (no product logic here). */

function offsetMs(atMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(atMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(atMs / 1000) * 1000;
}

/** The instant of a wall time on a date in a zone. */
export function zonedInstant(date: string, time: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0);
  const first = guess - offsetMs(guess, timeZone);
  return guess - offsetMs(first, timeZone);
}

export function zonedDate(atMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(atMs));
}

/**
 * The first Friday at `time` (shop zone) at least `leadMs` from now. The rush runs on the shop
 * clock ahead of the wall clock: the database stamps some rows with its own now() (the outbox
 * among them), and a hub clock behind it would see those rows as not yet due.
 */
export function nextFriday(nowMs: number, time: string, timeZone: string, leadMs: number): number {
  for (let day = 0; day < 15; day++) {
    const date = zonedDate(nowMs + day * 86_400_000, timeZone);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday !== 5) continue;
    const at = zonedInstant(date, time, timeZone);
    if (at >= nowMs + leadMs) return at;
  }
  throw new Error('No Friday found');
}
