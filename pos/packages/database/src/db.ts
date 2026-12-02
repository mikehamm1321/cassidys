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

export const DB_DEFAULTS = {
  connectionTimeoutMillis: 5000,
  statementTimeoutMillis: 15000,
  idleInTransactionTimeoutMillis: 30000,
} as const;

export interface DbOptions {
  connectionString: string;
  /** Pool size; the hub serves a handful of terminals, so small is right. */
  max?: number;
  applicationName?: string;
  /** Give up opening a connection after this long, so a hung server fails a request. */
  connectionTimeoutMillis?: number;
  /**
   * The server cancels any one statement after this long. 0 leaves it to the server's own
   * setting (no limit by default): the migration CLI uses that, since building an index on a
   * large table can take longer than any request should.
   */
  statementTimeoutMillis?: number;
  /** The server ends a session left idle inside an open transaction after this long. 0: none. */
  idleInTransactionTimeoutMillis?: number;
  /**
   * An idle pooled connection failed (the PostgreSQL service restarted, the network dropped).
   * The pool already threw that connection away and opens a new one on the next query; this
   * only reports it. Without a listener Node would treat the error as unhandled and stop the hub.
   */
  onPoolError?: (error: Error) => void;
}

export type Db = Kysely<Database>;

/** One line, the error code only: `detail` and the message can quote row data. */
function reportPoolError(error: Error): void {
  const code = (error as { code?: unknown }).code;
  process.stderr.write(
    `[db] idle connection error ${typeof code === 'string' ? code : 'UNKNOWN'}; the pool will reconnect\n`,
  );
}

const pools = new WeakMap<Db, pg.Pool>();

export function createDb(options: DbOptions): Db {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? 'cassidys-hub',
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? DB_DEFAULTS.connectionTimeoutMillis,
    // pg sends these as startup parameters, so every pooled connection carries them.
    // A value of 0 is not sent at all (the server's setting applies).
    statement_timeout: options.statementTimeoutMillis ?? DB_DEFAULTS.statementTimeoutMillis,
    idle_in_transaction_session_timeout:
      options.idleInTransactionTimeoutMillis ?? DB_DEFAULTS.idleInTransactionTimeoutMillis,
  });
  const onError = options.onPoolError ?? reportPoolError;
  // An idle client's error reaches both listeners below; report it once.
  const reported = new WeakSet<Error>();
  const report = (error: Error) => {
    if (reported.has(error)) return;
    reported.add(error);
    try {
      onError(error);
    } catch {
      // A failing reporter must not turn a dropped connection into a crash either.
    }
  };
  // Idle clients: the pool re-emits their errors here and drops them.
  pool.on('error', report);
  // Checked-out clients: the pool does not listen, so a connection the server ends between two
  // statements of a transaction (idle_in_transaction_session_timeout, a restart) would be an
  // unhandled 'error' and stop the process. The transaction's next statement fails instead, and
  // the pool discards the broken client when it is released.
  pool.on('connect', (client) => {
    client.on('error', report);
  });
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  pools.set(db, pool);
  return db;
}

/** The pool behind a database handle (tests check its options and listeners). */
export function poolOf(db: Db): pg.Pool | undefined {
  return pools.get(db);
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
