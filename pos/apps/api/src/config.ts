import { z } from 'zod';
import {
  CUSTOMER_CREDIT_DEFAULT_MAX_GRANT_CENTS,
  CUSTOMER_CREDIT_HARD_MAX_CENTS,
  MAPBOX_PUBLIC_TOKEN_PATTERN,
} from '@cassidys/contracts';
import { MAPBOX_TOKEN_PATTERN } from './customers/mapbox';
import {
  TWILIO_ACCOUNT_SID,
  TWILIO_API_KEY_SID,
  TWILIO_FROM_NUMBER,
  TWILIO_MESSAGING_SERVICE_SID,
} from './messages/twilio-provider';

/**
 * Hub API configuration, loaded from environment variables and validated once at
 * startup. Secrets (Stripe keys, DB passwords) are read here and nowhere else;
 * they are never logged. See `.env.example` for the list.
 */
/** Restricted Stripe TEST keys only (rk_test_…); live keys are refused here (H-PAY). */
const STRIPE_TEST_KEY = /^rk(?:cs)?_test_[A-Za-z0-9]+$/;

const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Location this hub serves (BLUEPRINT §4 principle 12). */
  LOCATION_ID: z.string().min(1).default('loc_main'),
  /** Required from M1-T04 onward; optional now so the skeleton boots without a DB. */
  DATABASE_URL: z
    .string()
    .refine((s) => s.startsWith('postgres://') || s.startsWith('postgresql://'), {
      message: 'must be a postgres:// URL',
    })
    .optional(),
  APP_VERSION: z.string().default('0.0.1'),
  /** Staff sessions (BLUEPRINT §14): idle timeout on shared terminals, absolute cap, PIN lockout. */
  SESSION_IDLE_SECONDS: z.coerce.number().int().min(10).default(120),
  /**
   * A driver signed in on a paired driver phone (owner, 2026-11-14: "keep phones signed in 15
   * minutes"). The phone is the driver's own and has its own lock; shop terminals are shared
   * and keep the short time above.
   */
  SESSION_IDLE_SECONDS_DRIVER_PHONE: z.coerce.number().int().min(10).default(900),
  /**
   * A cook signed in on a paired kitchen screen. The screen hangs on the wall and is read far
   * more than it is touched, so the terminal time would lock it between tickets. Twelve hours
   * by default (a full shift; SESSION_MAX_SECONDS still ends any sign-in). Managers and
   * everyone else on a kitchen screen keep the short time.
   */
  SESSION_IDLE_SECONDS_KITCHEN_SCREEN: z.coerce.number().int().min(10).default(43_200),
  SESSION_MAX_SECONDS: z.coerce.number().int().min(60).default(43_200),
  PIN_MAX_FAILURES: z.coerce.number().int().min(1).default(5),
  PIN_LOCKOUT_SECONDS: z.coerce.number().int().min(1).default(300),
  OVERRIDE_TTL_SECONDS: z.coerce.number().int().min(10).default(90),
  PAIRING_CODE_TTL_SECONDS: z.coerce.number().int().min(30).default(600),
  /** Q-15: display numbers reset each business day (default) or count on forever. */
  ORDER_NUMBERING: z.enum(['DAILY', 'CONTINUOUS']).default('DAILY'),
  /** Q-33 placeholder, minutes before requested time; snapshots retain their queued fire time. */
  SCHEDULE_PREP_LEAD_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  /**
   * AI phone orders (risk R-13; owner policy Q-46): per agent key, how many new orders and
   * quotes a minute, and the largest order the agent may take (staff take bigger ones).
   */
  AI_ORDER_CREATES_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(20),
  AI_ORDER_QUOTES_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(120),
  AI_ORDER_MAX_TOTAL_CENTS: z.coerce.number().int().min(100).max(10_000_000).default(30_000),
  AI_ORDER_MAX_ITEMS: z.coerce.number().int().min(1).max(200).default(30),
  /**
   * ADR-0019 (Q-109): the most one customer credit grant may be, in cents ($100.00 by
   * default). A larger grant is refused before any manager is asked for a PIN.
   */
  CUSTOMER_CREDIT_MAX_GRANT_CENTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(CUSTOMER_CREDIT_HARD_MAX_CENTS)
    .default(CUSTOMER_CREDIT_DEFAULT_MAX_GRANT_CENTS),
  /**
   * Owner, 2026-11-25 (note 6, D-6): every driver starts with the same bank, in cents ($20.00
   * by default). It is recorded on each new driver shift and shown at cash-out as the bank
   * coming back; nothing is issued or journaled for it.
   */
  DRIVER_BANK_CENTS: z.coerce.number().int().min(0).max(100_000).default(2000),
  /** Q-33 development defaults; owner has not confirmed shop preparation policy. */
  PROMISE_PICKUP_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  PROMISE_DELIVERY_MINUTES: z.coerce.number().int().min(0).max(360).default(30),
  PROMISE_DINE_IN_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  PROMISE_CATERING_MINUTES: z.coerce.number().int().min(0).max(360).default(45),
  PROMISE_LOAD_MINUTES_PER_ORDER: z.coerce.number().int().min(0).max(360).default(2),
  PROMISE_MAX_LOAD_MINUTES: z.coerce.number().int().min(0).max(360).default(60),
  /**
   * M6 card payments. `off` (default) exposes no card checkout. `sandbox` runs the
   * Stripe Terminal TEST sandbox approved in Q-38 with the account, location and
   * simulated reader below. Live card payments are not configurable yet (H-PAY).
   */
  CARD_PAYMENTS: z.enum(['off', 'sandbox']).default('off'),
  /**
   * M6-T11: a Credit payment recorded at the counter also opens the register (the card slip
   * goes into the drawer, as on SP-1). `off`: only cash opens it. Changeable (Q-40).
   */
  DRAWER_OPENS_ON_CREDIT: z.enum(['on', 'off']).default('on'),
  /**
   * Print the customer receipt by itself when a counter payment settles the order, once per
   * order (note 13, owner, 2026-11-25: on by default). `off`: staff press Receipt instead.
   */
  RECEIPT_AUTO_PRINT: z.enum(['on', 'off']).default('on'),
  /** Read from the ignored .env.stripe-sandbox; never logged or echoed in errors. */
  STRIPE_RESTRICTED_KEY: z
    .string()
    .refine((s) => STRIPE_TEST_KEY.test(s), { message: 'must be a restricted TEST key' })
    .optional(),
  STRIPE_ACCOUNT_ID: z
    .string()
    .regex(/^acct_[A-Za-z0-9]+$/, 'must be a Stripe account id')
    .optional(),
  STRIPE_TERMINAL_LOCATION_ID: z
    .string()
    .regex(/^tml_[A-Za-z0-9]+$/, 'must be a Terminal location id')
    .optional(),
  STRIPE_READER_ID: z
    .string()
    .regex(/^tmr_[A-Za-z0-9]+$/, 'must be a Terminal reader id')
    .optional(),
  /**
   * M10-T08 (ADR-0013): a copy of the erasure register outside the database, one JSON line
   * per erasure (ids and time only), so a restore from before an erasure can re-apply it.
   * The hub installer sets it next to the backups; unset, only the database keeps the register.
   */
  PRIVACY_REGISTER_FILE: z.string().min(1).optional(),
  /**
   * The internet check (BLUEPRINT §5.2, ADR-0009): an outside address the hub asks every 30 s
   * (any answer = up). `off` switches it off. Unset: the card company's API address, except in
   * tests (off).
   */
  // https only: a mistyped scheme would read as "down" forever and block cards.
  INTERNET_CHECK_URL: z.union([z.literal('off'), z.url({ protocol: /^https$/ })]).optional(),
  /**
   * M10-T03: the installed release folder holding `apps/<app>/dist`; the hub then serves the
   * POS at /pos/, the kitchen at /kds/, the admin at /admin/ and the driver app at /driver/.
   * Unset (development): the apps run on their own dev servers.
   */
  APPS_ROOT: z.string().min(1).optional(),
  /**
   * M10-T03 (threat T-06, R-25): HTTPS on the shop network. The hub's certificate as a PFX
   * file and a file holding its passphrase (both readable by the hub's account only). Unset:
   * plain HTTP (development, or a staff-only wired network until the certificate is in).
   */
  HTTPS_PFX_FILE: z.string().min(1).optional(),
  HTTPS_PFX_PASSPHRASE_FILE: z.string().min(1).optional(),
  /** M10-T08 retention sweep (Q-52 default 90): caller-ID log and AI caller name and number. */
  PRIVACY_CALLER_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  /**
   * Backlog 4 (H-DATA, owner's call): days a delivered outbox row (screen update, timed send,
   * paper release, text) is kept before the daily sweep deletes it. 0 or unset: off, nothing
   * is deleted. At least 7 when on. Failed and waiting rows, and the jobs of orders still
   * open, are kept whatever their age (packages/database/src/outbox/retention.ts).
   */
  OUTBOX_RETENTION_DAYS: z.coerce
    .number()
    .int()
    .max(3650)
    .refine((days) => days === 0 || days >= 7, 'OUTBOX_RETENTION_DAYS: 0 (off) or 7 to 3650')
    .default(0),
  /**
   * M8-T02 (ADR-0015): the hosted ordering service this hub calls out to. Both set: the hub
   * sends its heartbeat and menu there and takes online orders. Unset (the default): no
   * online ordering. The key is the shared secret of the two (32 characters or more).
   */
  ONLINE_ORDERING_URL: z.url().optional(),
  ONLINE_ORDERING_KEY: z.string().min(32).optional(),
  /** `paused`: the hub keeps in touch but tells the service the shop takes no online orders. */
  ONLINE_ORDERING: z.enum(['on', 'paused']).default('on'),
  ONLINE_ORDERING_POLL_MS: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
  /**
   * N-11 (review finding S-2): the most web drafts the intake keeps waiting for a person at
   * once; an order beyond it is refused ("please call the shop") and nothing is created. The
   * same number as the website's own "at most 40 orders may wait" (ONLINE_ORDERING.md): a
   * second lock on it, on the hub, not a new rule. At most 500 (what the count reads).
   */
  ONLINE_ORDERING_MAX_OPEN_DRAFTS: z.coerce.number().int().min(1).max(500).default(40),
  /**
   * M7-T13 (ADR-0018): `on`: the hub also takes AI phone orders from the ordering service
   * above (same URL and key), keeping one request open there. `off` (the default): a hub
   * with no phone agent behind the service does nothing new.
   */
  AI_ORDERS_VIA_ORDERING_SERVICE: z.enum(['on', 'off']).default('off'),
  /**
   * M8-T07b order texts. `none` (the default): the hub queues and sends nothing. `fake`: the
   * development provider that sends nothing anywhere, for trying the flow; refused on a
   * production hub. `twilio` (Q-65): the real provider, with the TWILIO_* settings below;
   * texts still go out only while the shop's own switch is on.
   */
  CUSTOMER_MESSAGES_PROVIDER: z.enum(['none', 'fake', 'twilio']).default('none'),
  /**
   * Q-65 `twilio`: the account, an API key (never the account's main token) and either the
   * shop's number or a messaging service, all from the hub's own `.env`. Never logged.
   */
  TWILIO_ACCOUNT_SID: z
    .string()
    .regex(TWILIO_ACCOUNT_SID, 'must be a Twilio account id')
    .optional(),
  TWILIO_API_KEY_SID: z
    .string()
    .regex(TWILIO_API_KEY_SID, 'must be a Twilio API key id')
    .optional(),
  TWILIO_API_KEY_SECRET: z
    .string()
    .refine((s) => s.length >= 16 && !/\s/.test(s), { message: 'must be a Twilio API key secret' })
    .optional(),
  TWILIO_FROM: z
    .string()
    .regex(TWILIO_FROM_NUMBER, 'must be a phone number in +1… form')
    .optional(),
  TWILIO_MESSAGING_SERVICE_SID: z
    .string()
    .regex(TWILIO_MESSAGING_SERVICE_SID, 'must be a Twilio messaging service id')
    .optional(),
  /**
   * Wave 12 (ADR-0016): Mapbox address suggestions and the delivery map. `MAPBOX_TOKEN` (public
   * `pk.` or secret `sk.`) stays on the hub and makes the suggestion calls. The map in the
   * browser may only ever get a public token: `MAPBOX_PUBLIC_TOKEN`, else `MAPBOX_TOKEN` when
   * it is a `pk.` one. Never logged or echoed.
   */
  MAPBOX_TOKEN: z
    .string()
    .max(500)
    .refine((s) => MAPBOX_TOKEN_PATTERN.test(s), { message: 'must be a Mapbox pk. or sk. token' })
    .optional(),
  MAPBOX_PUBLIC_TOKEN: z
    .string()
    .max(500)
    .refine((s) => MAPBOX_PUBLIC_TOKEN_PATTERN.test(s), {
      message: 'must be a Mapbox public (pk.) token',
    })
    .optional(),
  /**
   * H-SPEND: lookups whose result the hub keeps (the address cache, the delivery zone check)
   * use Mapbox's permanent mode, billed per request. Off until the owner turns it on.
   */
  MAPBOX_STORED_LOOKUPS: z.enum(['off', 'on']).default('off'),
  /** Where Mapbox is. Unset: Mapbox itself. For tests (a fake on this PC). */
  MAPBOX_API_URL: z.url().optional(),
  /** The shop's phone number as customers should see it on the ordering site. */
  STORE_PHONE: z.string().trim().min(1).max(32).optional(),
  /**
   * Graceful stop for upgrades (wave 24): when this file appears the hub deletes it, finishes
   * what it is doing and exits 0 (within about 25 s). Unset: no stop file is watched.
   */
  HUB_STOP_FILE: z.string().min(1).optional(),
  /** Pause between background checkout recovery passes (M6-T03a2b5b). */
  PAYMENT_RECOVERY_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
});

const EnvSchema = BaseEnvSchema.superRefine((env, ctx) => {
  // The key travels to this address on every call: only over HTTPS, or to this PC itself.
  if (
    env.ONLINE_ORDERING_URL !== undefined &&
    !/^https:\/\//i.test(env.ONLINE_ORDERING_URL) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(env.ONLINE_ORDERING_URL)
  )
    ctx.addIssue({
      code: 'custom',
      path: ['ONLINE_ORDERING_URL'],
      message: 'must be https:// (http:// only for localhost)',
    });
  if ((env.ONLINE_ORDERING_URL === undefined) !== (env.ONLINE_ORDERING_KEY === undefined))
    ctx.addIssue({
      code: 'custom',
      path: ['ONLINE_ORDERING_URL'],
      message: 'set ONLINE_ORDERING_URL and ONLINE_ORDERING_KEY together',
    });
  // The Mapbox token travels in this address's query string on every lookup.
  if (
    env.MAPBOX_API_URL !== undefined &&
    !/^https:\/\//i.test(env.MAPBOX_API_URL) &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(env.MAPBOX_API_URL)
  )
    ctx.addIssue({
      code: 'custom',
      path: ['MAPBOX_API_URL'],
      message: 'must be https:// (http:// only for localhost)',
    });
  if (env.MAPBOX_STORED_LOOKUPS === 'on' && env.MAPBOX_TOKEN === undefined)
    ctx.addIssue({
      code: 'custom',
      path: ['MAPBOX_STORED_LOOKUPS'],
      message: 'on needs MAPBOX_TOKEN',
    });
  if ((env.HTTPS_PFX_FILE === undefined) !== (env.HTTPS_PFX_PASSPHRASE_FILE === undefined))
    ctx.addIssue({
      code: 'custom',
      path: ['HTTPS_PFX_FILE'],
      message: 'set HTTPS_PFX_FILE and HTTPS_PFX_PASSPHRASE_FILE together',
    });
  // Q-65: Twilio is the one provider a production hub may have; the fake never.
  if (env.NODE_ENV === 'production' && env.CUSTOMER_MESSAGES_PROVIDER === 'fake')
    ctx.addIssue({
      code: 'custom',
      path: ['CUSTOMER_MESSAGES_PROVIDER'],
      message: 'the fake provider is refused on a production hub',
    });
  if (env.CUSTOMER_MESSAGES_PROVIDER === 'twilio') {
    const missing = (
      ['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'] as const
    ).filter((key) => env[key] === undefined);
    if (missing.length > 0)
      ctx.addIssue({
        code: 'custom',
        path: ['CUSTOMER_MESSAGES_PROVIDER'],
        message: `twilio needs ${missing.join(', ')}`,
      });
    if ((env.TWILIO_FROM === undefined) === (env.TWILIO_MESSAGING_SERVICE_SID === undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['CUSTOMER_MESSAGES_PROVIDER'],
        message: 'twilio needs exactly one of TWILIO_FROM and TWILIO_MESSAGING_SERVICE_SID',
      });
  }
  if (env.CARD_PAYMENTS !== 'sandbox') return;
  for (const key of [
    'STRIPE_RESTRICTED_KEY',
    'STRIPE_ACCOUNT_ID',
    'STRIPE_TERMINAL_LOCATION_ID',
    'STRIPE_READER_ID',
  ] as const) {
    if (env[key] === undefined)
      ctx.addIssue({ code: 'custom', path: [key], message: 'required when CARD_PAYMENTS=sandbox' });
  }
});

export type AppConfig = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * Parse and validate configuration. Error messages name the variable and the
 * rule that failed but never echo the value, so a bad secret can't leak into logs.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const key = issue.path.map(String).join('.') || '(root)';
      return `${key}: ${issue.message}`;
    });
    throw new ConfigError(problems);
  }
  return result.data;
}
