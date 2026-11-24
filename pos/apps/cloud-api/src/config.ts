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
 *   TRUST_PROXY             how many proxies stand in front ("true" = 1), or their
 *                           addresses or networks, so limits see the customer
 *   CLAIMED_STALE_HOURS     an order the hub took and never answered is closed after this
 *                           many hours (default 12, 1 to 48), then forgotten a day later
 *   LOG_LEVEL               default info
 *
 * The AI phone agent (M7-T13, ADR-0018); without ORDERING_AGENT_KEY its routes do not exist:
 *   ORDERING_AGENT_KEY            the agent's own secret (32+ characters, never the hub key)
 *   AI_ORDER_CREATES_PER_MINUTE   orders the agent may place in a minute (default 20, as the hub)
 *   AI_ORDER_QUOTES_PER_MINUTE    quotes in a minute (default 120, as the hub)
 *   AI_ORDER_MAX_ITEMS            the largest order by items (default 30, as the hub)
 *   AI_ORDER_MAX_TOTAL_CENTS      ... and by total, in cents (default 30000, as the hub)
 *   AI_ORDER_MAX_WAITING          phone orders waiting for the hub at once (default 10)
 */
export interface CloudConfig {
  hubKey: string;
  statusSecret: string | undefined;
  /** Proxy hops to believe, or the proxies' addresses and networks; undefined: none. */
  trustProxy: number | string | undefined;
  databaseUrl: string | undefined;
  siteDir: string;
  port: number;
  host: string;
  claimedStaleMs: number;
  /** How often the service closes and forgets old orders by itself (the hub's heartbeat does too). */
  sweepEveryMs: number;
  logLevel: string;
  /** M7-T13: the agent's key; undefined = no AI routes. */
  agentKey: string | undefined;
  ai: {
    createsPerMinute: number;
    quotesPerMinute: number;
    maxItems: number;
    maxTotalCents: number;
    maxWaiting: number;
  };
}

export const DEFAULT_CLAIMED_STALE_HOURS = 12;
/** Below this the hub could still be answering (it answers within 20 minutes while it runs). */
export const MIN_CLAIMED_STALE_HOURS = 1;
/** Above this, customer data would wait days for a hub that is not coming back. */
export const MAX_CLAIMED_STALE_HOURS = 48;
export const SWEEP_EVERY_MS = 10 * 60_000;
const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

export class ConfigError extends Error {}

const TRUST_PROXY_RULE =
  'TRUST_PROXY must be true, false, a number of proxies, or proxy addresses or networks (10.0.0.0/8)';

/**
 * "true" is ONE hop, not Fastify's `true`: that believes the first address in
 * x-forwarded-for, which the customer writes, so anyone could pick a fresh rate limit. One
 * hop takes the address the host's own proxy added last.
 */
export function parseTrustProxy(text: string | undefined): number | string | undefined {
  const value = (text ?? '').trim().toLowerCase();
  if (value === '' || value === 'false' || value === '0') return undefined;
  if (value === 'true') return 1;
  if (/^[1-9]\d{0,1}$/.test(value)) return Number(value);
  const entries = value.split(',').map((entry) => entry.trim());
  if (!entries.every(isAddressOrNetwork)) throw new ConfigError(TRUST_PROXY_RULE);
  return entries.join(',');
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** 4 or 6 for an IP address, else 0 (`node:net` is for services/hardware only). */
function ipFamily(address: string): 0 | 4 | 6 {
  if (IPV4.test(address)) return 4;
  if (!/^[0-9a-f:.]+$/.test(address) || !address.includes(':')) return 0;
  try {
    // The URL parser knows every IPv6 spelling and refuses anything else.
    new URL(`http://[${address}]/`);
    return 6;
  } catch {
    return 0;
  }
}

function isAddressOrNetwork(entry: string): boolean {
  const [address = '', bits, ...rest] = entry.split('/');
  const family = ipFamily(address);
  if (family === 0 || rest.length > 0) return false;
  if (bits === undefined) return true;
  return /^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128);
}

/** A whole number setting within its range; the message names the setting, never its value. */
function wholeNumber(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const text = env[name];
  if (text === undefined) return fallback;
  const value = Number(text);
  if (text.trim() === '' || !Number.isInteger(value) || value < min || value > max)
    throw new ConfigError(`${name} must be a whole number from ${String(min)} to ${String(max)}`);
  return value;
}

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
  const agentKey = env['ORDERING_AGENT_KEY'];
  if (agentKey !== undefined && agentKey.length < 32)
    throw new ConfigError('ORDERING_AGENT_KEY must be 32 characters or more');
  if (agentKey !== undefined && agentKey === hubKey)
    throw new ConfigError('ORDERING_AGENT_KEY must differ from ORDERING_HUB_KEY');
  const ai = {
    createsPerMinute: wholeNumber(env, 'AI_ORDER_CREATES_PER_MINUTE', 20, 1, 1_000),
    quotesPerMinute: wholeNumber(env, 'AI_ORDER_QUOTES_PER_MINUTE', 120, 1, 10_000),
    maxItems: wholeNumber(env, 'AI_ORDER_MAX_ITEMS', 30, 1, 200),
    maxTotalCents: wholeNumber(env, 'AI_ORDER_MAX_TOTAL_CENTS', 30_000, 100, 10_000_000),
    maxWaiting: wholeNumber(env, 'AI_ORDER_MAX_WAITING', 10, 1, 100),
  };
  const logLevel = env['LOG_LEVEL'] ?? 'info';
  if (!LEVELS.includes(logLevel))
    throw new ConfigError(`LOG_LEVEL must be one of ${LEVELS.join(', ')}`);
  return {
    hubKey,
    statusSecret: env['ORDERING_STATUS_SECRET'],
    trustProxy: parseTrustProxy(env['TRUST_PROXY']),
    databaseUrl: env['ORDERING_DATABASE_URL'] ?? env['DATABASE_URL'],
    siteDir:
      env['STOREFRONT_DIR'] ?? fileURLToPath(new URL('../../ordering/dist', import.meta.url)),
    port,
    host: env['HOST'] ?? '127.0.0.1',
    claimedStaleMs: Math.round(staleHours * 60 * 60_000),
    sweepEveryMs: SWEEP_EVERY_MS,
    logLevel,
    agentKey,
    ai,
  };
}
