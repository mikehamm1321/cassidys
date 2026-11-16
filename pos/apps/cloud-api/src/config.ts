import { fileURLToPath } from 'node:url';

/**
 * The ordering service's settings, from the environment (on a host: its secrets), never from
 * a file in the repository. Read once at start; a wrong value stops the service with a
 * message that names the setting, never its value.
 *
 *   ORDERING_HUB_KEY        the secret shared with the shop's hub (32+ characters)
 *   ORDERING_STATUS_SECRET  optional: keeps customers' status links across a hub key change
 *   DATABASE_URL            PostgreSQL (or ORDERING_DATABASE_URL); unset: in memory
 *   STOREFRONT_DIR          the built customer pages (default: apps/ordering/dist)
 *   PORT, HOST              where to listen (default 127.0.0.1:4100; a host sets its own)
 *   TRUST_PROXY             the proxy's address or network, so limits see the customer
 *   CLAIMED_STALE_HOURS     an order the hub took and never answered is closed after this
 *                           many hours (default 12, 1 to 48), then forgotten a day later
 *   LOG_LEVEL               default info
 */
export interface CloudConfig {
  hubKey: string;
  statusSecret: string | undefined;
  trustProxy: string | undefined;
  databaseUrl: string | undefined;
  siteDir: string;
  port: number;
  host: string;
  claimedStaleMs: number;
  /** How often the service closes and forgets old orders by itself (the hub's heartbeat does too). */
  sweepEveryMs: number;
  logLevel: string;
}

export const DEFAULT_CLAIMED_STALE_HOURS = 12;
/** Below this the hub could still be answering (it answers within 20 minutes while it runs). */
export const MIN_CLAIMED_STALE_HOURS = 1;
/** Above this, customer data would wait days for a hub that is not coming back. */
export const MAX_CLAIMED_STALE_HOURS = 48;
export const SWEEP_EVERY_MS = 10 * 60_000;
const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined>): CloudConfig {
  const hubKey = env['ORDERING_HUB_KEY'];
  if (hubKey === undefined || hubKey.length < 32)
    throw new ConfigError('ORDERING_HUB_KEY must be set (32 characters or more)');
  const staleText = env['CLAIMED_STALE_HOURS'];
  const staleHours = staleText === undefined ? DEFAULT_CLAIMED_STALE_HOURS : Number(staleText);
  if (
    !Number.isFinite(staleHours) ||
    staleHours < MIN_CLAIMED_STALE_HOURS ||
    staleHours > MAX_CLAIMED_STALE_HOURS
  )
    throw new ConfigError(
      `CLAIMED_STALE_HOURS must be a number of hours from ${String(MIN_CLAIMED_STALE_HOURS)} to ${String(MAX_CLAIMED_STALE_HOURS)}`,
    );
  const port = Number(env['PORT'] ?? 4100);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new ConfigError('PORT must be a port number');
  const logLevel = env['LOG_LEVEL'] ?? 'info';
  if (!LEVELS.includes(logLevel))
    throw new ConfigError(`LOG_LEVEL must be one of ${LEVELS.join(', ')}`);
  return {
    hubKey,
    statusSecret: env['ORDERING_STATUS_SECRET'],
    trustProxy: env['TRUST_PROXY'],
    databaseUrl: env['ORDERING_DATABASE_URL'] ?? env['DATABASE_URL'],
    siteDir:
      env['STOREFRONT_DIR'] ?? fileURLToPath(new URL('../../ordering/dist', import.meta.url)),
    port,
    host: env['HOST'] ?? '127.0.0.1',
    claimedStaleMs: Math.round(staleHours * 60 * 60_000),
    sweepEveryMs: SWEEP_EVERY_MS,
    logLevel,
  };
}
