import { sql } from 'kysely';
import { SCREEN_QUIET_AFTER_SECONDS, type SupportApp } from '@cassidys/contracts';
import type { CheckResult, Clock, IdGen, Severity } from '@cassidys/domain';
import type { Db } from '../db';
import { PrinterHealthStore } from '../production/health';
import { SupportIncidentStore, type QuietScreen } from '../support/store';

/**
 * M10-T07: the monitor's checks that read the hub database. Each returns one result a phone
 * can show; the alert rules (domain `evaluateAlerts`) decide when to tell the owner.
 */
export interface DatabaseCheckOptions {
  /** A live hub refuses to send food with no kitchen station on (R-01). */
  requireKitchenStation?: boolean;
  scheduleLeadMinutes?: number;
  /** Limits for `database-queries` (tests); default QUERY_LIMITS. */
  queryLimits?: QueryLimits;
}

/** Realtime and kitchen updates waiting this long mean screens are behind. */
export const OUTBOX_WARN_MS = 2 * 60_000;
export const OUTBOX_CRITICAL_MS = 10 * 60_000;
/** Updates that failed for good in this window are reported. */
export const DEAD_LETTER_WINDOW_MS = 24 * 60 * 60_000;

export async function outboxCheck(db: Db, clock: Clock): Promise<CheckResult> {
  const now = clock.now();
  const waiting = await db
    .selectFrom('outbox_events')
    .select((eb) => [
      eb.fn.countAll<string>().as('n'),
      eb.fn.min<Date | null>('available_at').as('oldest'),
    ])
    .where('published_at', 'is', null)
    .where('dead_at', 'is', null)
    .where('available_at', '<=', now)
    .executeTakeFirstOrThrow();
  const failed = await db
    .selectFrom('outbox_events')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('dead_at', '>', new Date(now.getTime() - DEAD_LETTER_WINDOW_MS))
    .executeTakeFirstOrThrow();
  const n = Number(waiting.n);
  const ageMs = waiting.oldest === null ? 0 : now.getTime() - new Date(waiting.oldest).getTime();
  const minutes = Math.floor(ageMs / 60_000);
  if (ageMs >= OUTBOX_WARN_MS)
    return {
      id: 'outbox',
      severity: ageMs >= OUTBOX_CRITICAL_MS ? 'critical' : 'warning',
      summary: `${String(n)} update${n === 1 ? '' : 's'} for terminals, kitchen screens or timed sends waiting ${String(minutes)} minutes: screens may be behind. Restart the hub if it does not clear.`,
    };
  const dead = Number(failed.n);
  if (dead > 0)
    return {
      id: 'outbox',
      severity: 'warning',
      summary: `${String(dead)} update${dead === 1 ? '' : 's'} failed for good in the last day: check the hub log.`,
    };
  return { id: 'outbox', severity: 'ok', summary: 'Updates are flowing' };
}

/** Wrong PINs or terminal lockouts in the last hour that look like guessing (M10-T01). */
export const PIN_GUESS_LIMITS = { wrongPins: 15, lockouts: 3 };

/**
 * M10-T01: slow PIN guessing can stay under each terminal's lockout, so the owner is told
 * when wrong PINs or lockouts pile up across the shop (normal days have a few typos).
 */
export async function pinGuessCheck(db: Db, clock: Clock): Promise<CheckResult> {
  const since = new Date(clock.now().getTime() - 60 * 60_000);
  const rows = await db
    .selectFrom('audit_logs')
    .select(['action', (eb) => eb.fn.countAll<string>().as('n')])
    .where('action', 'in', ['PIN_REJECTED', 'DEVICE_LOCKED'])
    .where('occurred_at', '>', since)
    .groupBy('action')
    .execute();
  const count = (action: string) => Number(rows.find((r) => r.action === action)?.n ?? 0);
  const wrong = count('PIN_REJECTED'),
    locks = count('DEVICE_LOCKED');
  if (wrong >= PIN_GUESS_LIMITS.wrongPins || locks >= PIN_GUESS_LIMITS.lockouts)
    return {
      id: 'pins',
      severity: 'warning',
      summary: `${String(wrong)} wrong PINs and ${String(locks)} terminal lockouts in the last hour: someone may be guessing PINs. Check the audit log, and change PINs if needed.`,
    };
  return { id: 'pins', severity: 'ok', summary: 'No sign of PIN guessing' };
}

/** The same alert every terminal shows (printers, kitchen stations, orders not sent). */
export async function kitchenChecks(
  db: Db,
  clock: Clock,
  idGen: IdGen,
  options: DatabaseCheckOptions = {},
): Promise<CheckResult[]> {
  const locations = await db.selectFrom('locations').select(['id', 'name']).execute();
  const health = new PrinterHealthStore(db, clock, idGen);
  const results: CheckResult[] = [];
  for (const location of locations) {
    const summary = await health.summary(location.id, options);
    const prefix = locations.length > 1 ? `${location.name}: ` : '';
    results.push({
      id: `kitchen:${location.id}`,
      // "unknown" (grey readings, nothing waiting) is not an alarm. Grey readings with tickets
      // waiting are already "down" in the summary (A8-03), so they reach the owner as critical.
      severity:
        summary.state === 'down' ? 'critical' : summary.state === 'degraded' ? 'warning' : 'ok',
      summary: `${prefix}${summary.message}`,
    });
  }
  return results;
}

/**
 * Support S0 "hub hanging" (docs/specifications/SUPPORT_AGENTS.md §4.1): what holds up the
 * database. The hub's own sessions are cut off by their statement timeout
 * (DB_DEFAULTS.statementTimeoutMillis, 15 s) and their idle-in-transaction timeout, so the
 * usual culprit is a session that is not the hub's: a database tool left with a transaction
 * open while holding a lock, or an update running. The check reports
 * (a) requests waiting on a lock longer than the wait limits;
 * (b) the session that blocks them, whatever its state, with how long its transaction has been
 *     open and its last statement's kind;
 * (c) a transaction open longer than the transaction limits while holding locks, even if
 *     nobody waits yet (the backup tools are left out: pg_dump holds a long transaction by
 *     design);
 * (d) a statement running longer than the running limits (a session not bound by the hub's
 *     timeout: psql, a migration).
 */
export interface QueryLimits {
  activeWarnMs: number;
  activeCriticalMs: number;
  lockWarnMs: number;
  lockCriticalMs: number;
  transactionWarnMs: number;
  transactionCriticalMs: number;
}
export const QUERY_LIMITS: QueryLimits = {
  activeWarnMs: 30_000,
  activeCriticalMs: 120_000,
  lockWarnMs: 10_000,
  lockCriticalMs: 60_000,
  transactionWarnMs: 5 * 60_000,
  transactionCriticalMs: 30 * 60_000,
};

/**
 * The application name the hub's own connections carry (createDb's default in ../db.ts; the
 * hub API sets no other). Only these are helped by restarting the hub.
 */
export const HUB_APPLICATION_NAME = 'cassidys-hub';
/** The backup tools, by application name: a long transaction is how they work. */
const BACKUP_APPLICATION_NAMES = ['pg_dump', 'pg_dumpall', 'pg_basebackup'];

/** Whose session it is: only this, never the application name itself, leaves PostgreSQL. */
export type SessionOwner = 'hub' | 'backup' | 'other';
export type SessionState = 'active' | 'idle-in-transaction' | 'idle';

/** One session, as the check sees it: no statement text, only its kind. */
export interface BusySession {
  /** The server process id: to match waiters with blockers; never shown. */
  pid: number;
  owner: SessionOwner;
  state: SessionState;
  /** "UPDATE orders", "SELECT" (for an idle session, its last statement); null when unsafe. */
  kind: string | null;
  /** How long its statement has been running; null when it is not running one. */
  runningMs: number | null;
  /** How long its transaction has been open; null outside a transaction. */
  transactionMs: number | null;
  /** How long it has waited for a lock; null when it is not waiting on one. */
  lockWaitMs: number | null;
  /** The sessions holding the lock it waits for (pg_blocking_pids). */
  blockedBy: readonly number[];
  /** Holds a lock on a table or rows (not only the catalog), so others may have to wait. */
  holdsLocks: boolean;
  /** Waiting on its own client, or a LISTEN: not "running" however long. */
  idleWork: boolean;
}

/** Statements whose first name after the keyword is the table (never a value). */
const TABLE_FIRST = new Set([
  'UPDATE',
  'INSERT',
  'DELETE',
  'LOCK',
  'TRUNCATE',
  'COPY',
  'VACUUM',
  'ANALYZE',
  'REINDEX',
  'CLUSTER',
  'ALTER',
  'REFRESH',
]);
/** First words that may be repeated; anything else is not named. */
const KNOWN_KEYWORDS = new Set([
  ...TABLE_FIRST,
  'SELECT',
  'WITH',
  'MERGE',
  'CREATE',
  'DROP',
  'CALL',
  'DO',
  'FETCH',
  'COMMIT',
  'ROLLBACK',
  'BEGIN',
  'SAVEPOINT',
  'PREPARE',
  'EXECUTE',
]);
/**
 * Read inside PostgreSQL, so the statement text never reaches this process: the first word,
 * then (past INTO / FROM / TABLE / ONLY) a plain or quoted name and an optional `.name`. Bound
 * as a parameter (no escaping in the SQL text).
 */
const KIND_PATTERN =
  '^\\s*([A-Za-z]+)(?:(?:\\s+(?:into|from|table|only))*\\s+"?([A-Za-z_][A-Za-z0-9_$]*)"?(?:\\."?([A-Za-z_][A-Za-z0-9_$]*)"?)?)?';

/** `regexp_match` groups → "UPDATE orders"; the table only where it comes first. */
export function statementKind(words: readonly (string | null)[] | null): string | null {
  const keyword = words?.[0]?.toUpperCase();
  if (keyword === undefined || !KNOWN_KEYWORDS.has(keyword)) return null;
  const table = words?.[2] ?? words?.[1] ?? null;
  const kind = TABLE_FIRST.has(keyword) && table !== null ? `${keyword} ${table}` : keyword;
  return kind.slice(0, 60);
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 120) return `${String(seconds)} second${seconds === 1 ? '' : 's'}`;
  return `${String(Math.floor(seconds / 60))} minutes`;
}

const level = (ms: number, warn: number, critical: number): Severity =>
  ms >= critical ? 'critical' : ms >= warn ? 'warning' : 'ok';
const RANK: Record<Severity, number> = { ok: 0, warning: 1, critical: 2 };

/** "a request (UPDATE orders) running for 40 seconds" / "a session doing nothing …". */
function describeHolder(s: BusySession): string {
  const open =
    s.transactionMs === null ? '' : ` with a transaction open for ${duration(s.transactionMs)}`;
  if (s.state === 'active')
    return `a database request${s.kind === null ? '' : ` (${s.kind})`} running for ${duration(s.runningMs ?? 0)}${open}`;
  const last = s.kind === null ? '' : ` (its last request: ${s.kind})`;
  return s.transactionMs === null
    ? `a database session doing nothing that still holds a lock${last}`
    : `a database session doing nothing${open}${last}`;
}

/**
 * The sessions at the root of every waiter's chain: a blocker that is itself waiting is
 * followed to whoever holds it up. Waiters on a blocker the check cannot see are counted.
 */
function rootBlockers(
  waiting: readonly BusySession[],
  byPid: ReadonlyMap<number, BusySession>,
): { roots: BusySession[]; unseen: boolean } {
  const roots = new Map<number, BusySession>();
  const seen = new Set<number>();
  let unseen = false;
  const queue = waiting.flatMap((w) => [...w.blockedBy]);
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const s = byPid.get(pid);
    if (s === undefined) unseen = true;
    else if (s.blockedBy.length > 0 && s.lockWaitMs !== null) queue.push(...s.blockedBy);
    else roots.set(pid, s);
  }
  return { roots: [...roots.values()], unseen };
}

const BY_TRANSACTION = (a: BusySession, b: BusySession) =>
  (b.transactionMs ?? b.runningMs ?? 0) - (a.transactionMs ?? a.runningMs ?? 0);

/** What to do, by whose session is at fault (several kinds: each sentence once). */
function advice(culprits: readonly BusySession[]): string[] {
  const owners = new Set(culprits.map((s) => s.owner));
  const out: string[] = [];
  if (owners.has('other'))
    out.push(
      'Something outside the hub (a database tool or an update) is holding it; close that tool.',
    );
  if (owners.has('backup'))
    out.push('The backup is holding it; it clears by itself when the backup ends.');
  if (owners.has('hub') || owners.size === 0) out.push('Restart the hub if it does not clear.');
  return out;
}

/** The rules of `database-queries`, on sessions already read (pure). */
export function queriesCheckFromSessions(
  sessions: readonly BusySession[],
  limits: QueryLimits = QUERY_LIMITS,
): CheckResult {
  const byPid = new Map(sessions.map((s) => [s.pid, s]));
  const levels: Severity[] = ['ok'];
  const parts: string[] = [];
  const culprits: BusySession[] = [];
  const named = (kind: string | null, many: boolean) =>
    kind === null ? '' : many ? ` (the longest: ${kind})` : ` (${kind})`;

  // (a) waiting on a lock. The backup waiting is the backup's business.
  const waiting = sessions
    .filter(
      (s) => s.owner !== 'backup' && s.lockWaitMs !== null && s.lockWaitMs >= limits.lockWarnMs,
    )
    .sort((a, b) => (b.lockWaitMs ?? 0) - (a.lockWaitMs ?? 0));
  const first = waiting[0];
  const reported = new Set<number>();
  if (first !== undefined) {
    const ms = first.lockWaitMs ?? 0;
    levels.push(level(ms, limits.lockWarnMs, limits.lockCriticalMs));
    parts.push(
      waiting.length > 1
        ? `${String(waiting.length)} database requests have been waiting up to ${duration(ms)} for another to finish${named(first.kind, true)}.`
        : `A database request${named(first.kind, false)} has been waiting ${duration(ms)} for another to finish.`,
    );
    // (b) whoever blocks them, whatever its state.
    const { roots, unseen } = rootBlockers(waiting, byPid);
    roots.sort(BY_TRANSACTION);
    const worst = roots[0];
    if (worst !== undefined) {
      parts.push(
        roots.length > 1
          ? `${String(roots.length)} sessions are holding ${waiting.length > 1 ? 'them' : 'it'} up; the longest is ${describeHolder(worst)}.`
          : `${waiting.length > 1 ? 'They are' : 'It is'} held up by ${describeHolder(worst)}.`,
      );
      for (const root of roots) {
        reported.add(root.pid);
        culprits.push(root);
        if (root.transactionMs !== null && root.owner !== 'backup')
          levels.push(
            level(root.transactionMs, limits.transactionWarnMs, limits.transactionCriticalMs),
          );
      }
    }
    if (worst === undefined || unseen) culprits.push(...waiting);
  }

  // (c) a long transaction holding locks, even with nobody waiting yet.
  const long = sessions
    .filter(
      (s) =>
        s.owner !== 'backup' &&
        !reported.has(s.pid) &&
        s.holdsLocks &&
        s.transactionMs !== null &&
        s.transactionMs >= limits.transactionWarnMs,
    )
    .sort(BY_TRANSACTION);
  const oldest = long[0];
  if (oldest !== undefined) {
    const ms = oldest.transactionMs ?? 0;
    levels.push(level(ms, limits.transactionWarnMs, limits.transactionCriticalMs));
    for (const s of long) reported.add(s.pid);
    culprits.push(...long);
    parts.push(
      long.length > 1
        ? `${String(long.length)} database sessions have kept a transaction open while holding locks; the longest is ${describeHolder(oldest)}.`
        : `There is ${describeHolder(oldest)}, holding locks.`,
    );
  }

  // (d) a statement running long (a session the hub's statement timeout does not bind).
  const running = sessions
    .filter(
      (s) =>
        s.owner !== 'backup' &&
        !reported.has(s.pid) &&
        s.state === 'active' &&
        !s.idleWork &&
        s.lockWaitMs === null &&
        (s.runningMs ?? 0) >= limits.activeWarnMs,
    )
    .sort((a, b) => (b.runningMs ?? 0) - (a.runningMs ?? 0));
  const longest = running[0];
  if (longest !== undefined) {
    const ms = longest.runningMs ?? 0;
    levels.push(level(ms, limits.activeWarnMs, limits.activeCriticalMs));
    culprits.push(...running);
    parts.push(
      running.length > 1
        ? `${String(running.length)} database requests have been running for up to ${duration(ms)}${named(longest.kind, true)}.`
        : `A database request${named(longest.kind, false)} has been running for ${duration(ms)}.`,
    );
  }

  const severity = levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  if (severity === 'ok')
    return { id: 'database-queries', severity: 'ok', summary: 'No database request is stuck' };
  parts.push(
    waiting.length > 0
      ? 'Orders may not save.'
      : oldest !== undefined
        ? 'Orders may not save if they need what it holds.'
        : 'Orders may be slow to save.',
  );
  parts.push(...advice(culprits));
  return { id: 'database-queries', severity, summary: parts.join(' ') };
}

/**
 * Support S0: the sessions of this database that could hold the shop up, read in one
 * statement. Leaves out this check's own session and background work (autovacuum, replication);
 * an idle session is read only when it blocks someone (a session-level lock). Only kinds,
 * owners, counts and durations come back, never the statement text or its parameters, nor
 * the application name (only whose it is).
 */
export async function databaseQueriesCheck(
  db: Db,
  limits: QueryLimits = QUERY_LIMITS,
): Promise<CheckResult> {
  const { rows } = await sql<{
    pid: number;
    owner: SessionOwner;
    state: string | null;
    words: (string | null)[] | null;
    running_ms: number | string | null;
    transaction_ms: number | string | null;
    lock_wait_ms: number | string | null;
    blocked_by: number[] | null;
    holds_locks: boolean;
    idle_work: boolean;
  }>`
    with sessions as (
      select a.*,
             case when a.wait_event_type = 'Lock' then pg_blocking_pids(a.pid) end as blockers
        from pg_stat_activity a
       where a.datname = current_database()
         and a.pid <> pg_backend_pid()
         and a.backend_type = 'client backend'
    )
    select s.pid,
           case when s.application_name = ${HUB_APPLICATION_NAME} then 'hub'
                when s.application_name = any(${BACKUP_APPLICATION_NAMES}::text[]) then 'backup'
                else 'other' end as owner,
           s.state,
           regexp_match(s.query, ${KIND_PATTERN}, 'i') as words,
           case when s.state = 'active' then
             extract(epoch from (clock_timestamp() - s.query_start)) * 1000 end as running_ms,
           extract(epoch from (clock_timestamp() - s.xact_start)) * 1000 as transaction_ms,
           case when s.wait_event_type = 'Lock' then
             extract(epoch from (clock_timestamp() - coalesce(
               (select min(l.waitstart) from pg_locks l where l.pid = s.pid and not l.granted),
               s.query_start))) * 1000
           end as lock_wait_ms,
           coalesce(s.blockers, '{}') as blocked_by,
           -- A lock on a table or index of this database (OIDs from 16384 are user objects, not
           -- the catalog), a written row (its transaction id) or an advisory lock.
           exists (
             select 1 from pg_locks l
              where l.pid = s.pid and l.granted
                and ((l.locktype = 'relation' and l.relation >= 16384)
                     or l.locktype in ('transactionid', 'tuple', 'advisory'))
           ) as holds_locks,
           (coalesce(s.wait_event_type, '') = 'Client'
             or s.query ~* '^[[:space:]]*(un)?listen[[:>:]]') as idle_work
      from sessions s
     where s.state is distinct from 'idle'
        or s.pid in (select unnest(w.blockers) from sessions w)
  `.execute(db);
  const number = (v: number | string | null) => (v === null ? null : Math.max(0, Number(v)));
  return queriesCheckFromSessions(
    rows.map((r) => ({
      pid: r.pid,
      owner: r.owner,
      state:
        r.state === 'active'
          ? 'active'
          : r.state?.startsWith('idle in transaction') === true
            ? 'idle-in-transaction'
            : 'idle',
      kind: statementKind(r.words),
      runningMs: number(r.running_ms),
      transactionMs: number(r.transaction_ms),
      lockWaitMs: number(r.lock_wait_ms),
      blockedBy: (r.blocked_by ?? []).map(Number),
      holdsLocks: r.holds_locks,
      idleWork: r.idle_work,
    })),
    limits,
  );
}

/**
 * Support S0 "screens gone quiet": a screen whose last check-in is older than this was simply
 * not used today (left off overnight without closing the page, a spare tablet), not frozen.
 */
export const SCREEN_UNUSED_AFTER_HOURS = 12;
/** Quiet screens named in the sentence; the rest are counted ("and 2 more screens"). */
export const SCREENS_NAMED_MAX = 3;

const SCREEN_NOUN: Record<SupportApp, string> = {
  POS: 'order terminal',
  KDS: 'kitchen screen',
  ADMIN: 'back-office screen',
  DRIVER: 'driver screen',
};

/** The `screens` sentence for one location's quiet screens (pure; at least one screen). */
export function quietScreensSentence(screens: readonly QuietScreen[]): string {
  const named = screens
    .slice(0, SCREENS_NAMED_MAX)
    .map((s) => `the ${SCREEN_NOUN[s.app]} '${s.name.replace(/'/g, '’').trim()}'`);
  const more = screens.length - named.length;
  const list =
    more > 0
      ? `${named.join(', ')} and ${String(more)} more screen${more === 1 ? '' : 's'}`
      : named.length === 1
        ? (named[0] ?? '')
        : `${named.slice(0, -1).join(', ')} and ${named.at(-1) ?? ''}`;
  const one = screens.length === 1;
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${one ? 'has' : 'have'} stopped checking in. ${one ? 'It' : 'They'} may be frozen, switched off without closing, or off the network.`;
}

/**
 * Support S0 (SUPPORT_AGENTS.md §4.1): paired screens silent for SCREEN_QUIET_AFTER_SECONDS
 * that were not closed on purpose. One check for every screen, so one alert and one incident
 * however many go quiet (the sentence changes as they come and go); never critical (a tablet
 * with a flat battery is not an emergency). Screens last seen over SCREEN_UNUSED_AFTER_HOURS
 * ago are left out here; closed screens and revoked devices by `SupportIncidentStore.quietScreens`.
 *
 * Known limit: the freeze watcher in each app (packages/ui support/watchdog) runs on the same
 * processor as the page, so on a machine whose processor is fully busy it may not get to run
 * and a real freeze goes unreported; this check is then the backstop, once check-ins stop too.
 */
export async function quietScreensCheck(db: Db, clock: Clock, idGen: IdGen): Promise<CheckResult> {
  const now = clock.now();
  const unusedBefore = now.getTime() - SCREEN_UNUSED_AFTER_HOURS * 3_600_000;
  const store = new SupportIncidentStore(db, idGen);
  const locations = await db
    .selectFrom('locations')
    .select(['id', 'name'])
    .orderBy('name')
    .orderBy('id')
    .execute();
  const sentences: string[] = [];
  for (const location of locations) {
    const quiet = (await store.quietScreens(location.id, now, SCREEN_QUIET_AFTER_SECONDS)).filter(
      (s) => Date.parse(s.lastAt) >= unusedBefore,
    );
    if (quiet.length === 0) continue;
    const prefix = locations.length > 1 ? `${location.name}: ` : '';
    sentences.push(`${prefix}${quietScreensSentence(quiet)}`);
  }
  if (sentences.length === 0)
    return { id: 'screens', severity: 'ok', summary: 'Every screen in use is checking in' };
  return { id: 'screens', severity: 'warning', summary: sentences.join(' ') };
}

export async function databaseChecks(
  db: Db,
  clock: Clock,
  idGen: IdGen,
  options: DatabaseCheckOptions = {},
): Promise<CheckResult[]> {
  return [
    await outboxCheck(db, clock),
    await pinGuessCheck(db, clock),
    ...(await kitchenChecks(db, clock, idGen, options)),
    await quietScreensCheck(db, clock, idGen),
    ...(await queriesCheckOrSkip(db, options.queryLimits)),
  ];
}

/** A failure to read pg_stat_activity is not the database being down: the check is skipped. */
async function queriesCheckOrSkip(db: Db, limits?: QueryLimits): Promise<CheckResult[]> {
  try {
    return [await databaseQueriesCheck(db, limits)];
  } catch {
    return [];
  }
}
