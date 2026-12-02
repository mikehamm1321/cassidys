/**
 * The load test's own hub: the real hub app (apps/api buildApp) in a child process, on the
 * load test's database and a free port, on the rush's shop clock (sim-clock.ts) and with a
 * fake address lookup. Started and killed by hub.ts; a kill is a real crash of this process.
 *
 * Messages from the runner (process IPC): { id, cmd: 'internet', up } switches the fake
 * internet (the address lookup fails while it is down); { id, cmd: 'clock', offsetMs }
 * follows the runner's clock jumps; { id, cmd: 'memory' } answers the process's memory.
 * Never run by hand: it needs the environment hub.ts builds.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDb } from '@cassidys/database';
import { coordinatesOf } from './geo';
import { SimClock } from './sim-clock';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const API = join(ROOT, 'apps', 'api', 'src');

interface HubApp {
  listen: (options: { host: string; port: number }) => Promise<string>;
  close: () => Promise<void>;
  ready: () => Promise<unknown>;
}
interface Message {
  id: number;
  cmd: 'internet' | 'clock' | 'memory';
  up?: boolean;
  offsetMs?: number;
}

const env = process.env;
const clock = SimClock.fromEnv(env);
let internetUp = env['LOAD_INTERNET'] !== 'down';
let lookups = 0;

// Imported by path, not by package: the hub app is not a library (and its sources stay out of
// this package's type check).
const { buildApp } = (await import(pathToFileURL(join(API, 'app.ts')).href)) as {
  buildApp: (deps: Record<string, unknown>) => HubApp;
};
const { loadConfig } = (await import(pathToFileURL(join(API, 'config.ts')).href)) as {
  loadConfig: (env: Record<string, string | undefined>) => unknown;
};

const url = env['DATABASE_URL'];
if (url === undefined) throw new Error('DATABASE_URL is not set');
const port = Number(env['PORT']);
const db = createDb({ connectionString: url, max: 10, applicationName: 'cassidys-load-hub' });

const geocoder = {
  name: 'load-test-lookup',
  storage: 'PERMANENT_ALLOWED',
  freshForSeconds: 30 * 86_400,
  locate: (address: { line1: string }) => {
    lookups += 1;
    if (!internetUp) return Promise.reject(new Error('Synthetic internet cut'));
    const at = coordinatesOf(address.line1);
    return Promise.resolve(
      at === undefined
        ? { kind: 'NO_MATCH' }
        : { kind: 'MATCH', coordinates: at, precision: 'ROOFTOP' },
    );
  },
};

const app = buildApp({
  config: loadConfig({
    NODE_ENV: 'development',
    LOG_LEVEL: 'error',
    LOCATION_ID: env['LOCATION_ID'],
    SESSION_IDLE_SECONDS: '86400',
    SESSION_IDLE_SECONDS_DRIVER_PHONE: '86400',
    SESSION_IDLE_SECONDS_KITCHEN_SCREEN: '86400',
    SESSION_MAX_SECONDS: '86400',
    OVERRIDE_TTL_SECONDS: '600',
    INTERNET_CHECK_URL: 'off',
    ONLINE_ORDERING_URL: env['LOAD_ONLINE_URL'],
    ONLINE_ORDERING_KEY: env['LOAD_ONLINE_KEY'],
    ONLINE_ORDERING_POLL_MS: '1000',
    AI_ORDER_CREATES_PER_MINUTE: '1000',
    AI_ORDER_QUOTES_PER_MINUTE: '10000',
    DRAWER_OPENS_ON_CREDIT: 'off',
    RECEIPT_AUTO_PRINT: 'off',
    STORE_PHONE: '(831) 555-0100',
  }),
  db,
  clock,
  geocoder,
  outbox: { enabled: true, pollMs: 100 },
  dispatchPlanner: { intervalMs: 1000 },
  messages: { provider: null, loop: false },
  payments: { recovery: { enabled: false } },
});
await app.ready();
await app.listen({ host: '127.0.0.1', port });

process.on('message', (raw: unknown) => {
  const message = raw as Message;
  let result: unknown = true;
  if (message.cmd === 'internet') internetUp = message.up === true;
  else if (message.cmd === 'clock') clock.syncOffset(message.offsetMs ?? 0);
  else result = { ...process.memoryUsage(), lookups };
  process.send?.({ id: message.id, result });
});
process.once('disconnect', () => {
  void app.close().finally(() => process.exit(0));
});
process.send?.({ ready: true });
