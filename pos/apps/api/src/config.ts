import { z } from 'zod';

/**
 * Hub API configuration, loaded from environment variables and validated once at
 * startup. Secrets (Stripe keys, DB passwords) are read here and nowhere else;
 * they are never logged. See `.env.example` for the list.
 */
const EnvSchema = z.object({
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
  SESSION_MAX_SECONDS: z.coerce.number().int().min(60).default(43_200),
  PIN_MAX_FAILURES: z.coerce.number().int().min(1).default(5),
  PIN_LOCKOUT_SECONDS: z.coerce.number().int().min(1).default(300),
  OVERRIDE_TTL_SECONDS: z.coerce.number().int().min(10).default(90),
  PAIRING_CODE_TTL_SECONDS: z.coerce.number().int().min(30).default(600),
  /** Q-15: display numbers reset each business day (default) or count on forever. */
  ORDER_NUMBERING: z.enum(['DAILY', 'CONTINUOUS']).default('DAILY'),
  /** Q-33 placeholder, minutes before requested time; snapshots retain their queued fire time. */
  SCHEDULE_PREP_LEAD_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  /** Q-33 development defaults; owner has not confirmed shop preparation policy. */
  PROMISE_PICKUP_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  PROMISE_DELIVERY_MINUTES: z.coerce.number().int().min(0).max(360).default(30),
  PROMISE_DINE_IN_MINUTES: z.coerce.number().int().min(0).max(360).default(15),
  PROMISE_CATERING_MINUTES: z.coerce.number().int().min(0).max(360).default(45),
  PROMISE_LOAD_MINUTES_PER_ORDER: z.coerce.number().int().min(0).max(360).default(2),
  PROMISE_MAX_LOAD_MINUTES: z.coerce.number().int().min(0).max(360).default(60),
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
