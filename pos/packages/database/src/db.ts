import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import type { Database } from './schema';

const { Pool, types } = pg;

// BIGINT (OID 20) arrives as a string by default. Money is BIGINT cents, so parse
// to a number but refuse anything outside the safe-integer range rather than
// silently losing precision (BLUEPRINT §4 principle 3).
// DATE columns stay YYYY-MM-DD strings (business dates are calendar days, not instants).
types.setTypeParser(types.builtins.DATE, (value: string): string => value);
types.setTypeParser(types.builtins.INT8, (value: string): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`BIGINT value ${value} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return n;
});
// NUMERIC (OID 1700) is not used for money; keep it as a string so nobody is tempted.

export interface DbOptions {
  connectionString: string;
  /** Pool size; the hub serves a handful of terminals, so small is right. */
  max?: number;
  applicationName?: string;
}

export type Db = Kysely<Database>;

export function createDb(options: DbOptions): Db {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? 'cassidys-hub',
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/**
 * Guard for destructive dev commands (`db:reset`): only local databases, never
 * in production. The hub's real database is reset by restore, not by this.
 */
export function assertDevDatabase(connectionString: string, nodeEnv: string | undefined): void {
  if (nodeEnv === 'production') {
    throw new Error('Refusing to reset a database with NODE_ENV=production');
  }
  let host: string;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    throw new Error('DATABASE_URL is not a valid URL');
  }
  const local = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']);
  if (!local.has(host) && !host.endsWith('.localhost')) {
    throw new Error(`Refusing to reset a non-local database host "${host}"`);
  }
}

/** Cheap liveness probe for health checks. Throws if the database is unreachable. */
export async function ping(db: Db): Promise<void> {
  await sql`select 1`.execute(db);
}
