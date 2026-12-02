/**
 * Development only: run the hub as if it were another time of day.
 *
 *   pnpm --filter @cassidys/app-api exec tsx --env-file-if-exists=../../.env \
 *     scripts/dev-hub-at.ts 18:00 [port]
 *
 * Why: what the hub answers depends on the clock. After the last-order time (9:50 pm) it
 * refuses web and AI phone orders until the business day turns at 4 am, and store hours do
 * the same. Recording the AI agent's fixtures, or trying a phone order by hand, late in the
 * evening would capture "closed" for everything. This starts the same app as `pnpm dev`
 * with a clock shifted so that it is HH:MM today in the shop's time zone at start, and runs
 * on from there.
 *
 * It refuses to start in production, and it uses its own port (default 4010) so it never
 * replaces a hub that is already running. Everything written through it carries shifted
 * times: point it at a development database only.
 */
import { createDb } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const [, , at = '18:00', portArg = '4010'] = process.argv;
const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
const port = Number(portArg);
if (match === null || !Number.isInteger(port) || port < 1024 || port > 65535) {
  process.stderr.write('usage: dev-hub-at.ts HH:MM [port 1024-65535]\n');
  process.exit(64);
}

const config = { ...loadConfig(), PORT: port };
if (config.NODE_ENV === 'production') {
  process.stderr.write('dev-hub-at: never in production (it shifts the clock)\n');
  process.exit(78);
}

/** Milliseconds to add to the real clock so the shop's local time now reads `at`. */
function shiftFor(timeZone: string, hour: number, minute: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const read = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const nowSeconds = read('hour') * 3600 + read('minute') * 60 + read('second');
  return (hour * 3600 + minute * 60 - nowSeconds) * 1000;
}

const db =
  config.DATABASE_URL === undefined
    ? undefined
    : createDb({ connectionString: config.DATABASE_URL });
// The shop's zone is the location's; the pricing default is the same one the seed uses.
const timeZone = process.env['DEV_HUB_TIME_ZONE'] ?? 'America/Los_Angeles';
const shift = shiftFor(timeZone, Number(match[1]), Number(match[2]));
const clock: Clock = {
  now: () => new Date(Date.now() + shift),
  nowMs: () => Date.now() + shift,
  nowIso: () => new Date(Date.now() + shift).toISOString(),
};

const app = buildApp(db === undefined ? { config, clock } : { config, db, clock });
if (db !== undefined)
  app.addHook('onClose', async () => {
    await db.destroy();
  });
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app.close().finally(() => process.exit(0));
  });
await app.listen({ host: config.HOST, port });
app.log.warn(
  { at, timeZone, port, shiftMinutes: Math.round(shift / 60_000) },
  'DEVELOPMENT HUB WITH A SHIFTED CLOCK: every time it writes is shifted',
);
