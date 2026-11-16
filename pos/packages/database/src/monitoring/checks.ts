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
      // "unknown" (no printer has reported yet) is what terminals show in grey, not an alarm.
      severity:
        summary.state === 'down' ? 'critical' : summary.state === 'degraded' ? 'warning' : 'ok',
      summary: `${prefix}${summary.message}`,
    });
  }
  return results;
}

/**
 * Support S0 "hub hanging" (docs/specifications/SUPPORT_AGENTS.md §4.1): a request running this
 * long, or waiting this long on a lock another holds, is holding up the shop.
 */
export interface QueryLimits {
  activeWarnMs: number;
  activeCriticalMs: number;
  lockWarnMs: number;
  lockCriticalMs: number;
}
export const QUERY_LIMITS: QueryLimits = {
  activeWarnMs: 30_000,
  activeCriticalMs: 120_000,
  lockWarnMs: 10_000,
  lockCriticalMs: 60_000,
};

/** One busy session, as the check sees it: no statement text, only its kind. */
export interface BusySession {
  /** "UPDATE orders", "SELECT"; null when it cannot be told safely. */
  kind: string | null;
  runningMs: number;
  /** How long it has waited for a lock; null when it is not waiting on one. */
  lockWaitMs: number | null;
  /** Sessions waiting on a lock this one holds. */
  blocking: number;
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

/** The rules of `database-queries`, on sessions already read (pure). */
export function queriesCheckFromSessions(
  sessions: readonly BusySession[],
  limits: QueryLimits = QUERY_LIMITS,
): CheckResult {
  // A session waiting on a lock is counted as waiting, not also as running long.
  const running = sessions
    .filter((s) => s.lockWaitMs === null && s.runningMs >= limits.activeWarnMs)
    .sort((a, b) => b.runningMs - a.runningMs);
  const waiting = sessions
    .filter((s) => s.lockWaitMs !== null && s.lockWaitMs >= limits.lockWarnMs)
    .sort((a, b) => (b.lockWaitMs ?? 0) - (a.lockWaitMs ?? 0));
  const parts: string[] = [];
  const levels: Severity[] = ['ok'];
  const named = (kind: string | null, many: boolean) =>
    kind === null ? '' : many ? ` (the longest: ${kind})` : ` (${kind})`;
  const longest = running[0];
  if (longest !== undefined) {
    levels.push(level(longest.runningMs, limits.activeWarnMs, limits.activeCriticalMs));
    const many = running.length > 1;
    const behind = running.some((s) => s.blocking > 0)
      ? ` and others are waiting behind ${many ? 'them' : 'it'}`
      : '';
    parts.push(
      many
        ? `${String(running.length)} database requests have been running for up to ${duration(longest.runningMs)}${named(longest.kind, true)}${behind}.`
        : `A database request${named(longest.kind, false)} has been running for ${duration(longest.runningMs)}${behind}.`,
    );
  }
  const first = waiting[0];
  if (first !== undefined) {
    const ms = first.lockWaitMs ?? 0;
    levels.push(level(ms, limits.lockWarnMs, limits.lockCriticalMs));
    parts.push(
      waiting.length > 1
        ? `${String(waiting.length)} database requests have been waiting up to ${duration(ms)} for another to finish${named(first.kind, true)}.`
        : `A database request${named(first.kind, false)} has been waiting ${duration(ms)} for another to finish.`,
    );
  }
  const severity = levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  if (severity === 'ok')
    return { id: 'database-queries', severity: 'ok', summary: 'No database request is stuck' };
  parts.push(waiting.length > 0 ? 'Orders may not save.' : 'Orders may be slow to save.');
  parts.push('Restart the hub if it does not clear.');
  return { id: 'database-queries', severity, summary: parts.join(' ') };
}

/**
 * Support S0: requests in this database running long, or waiting on a lock. Leaves out this
 * check's own session, idle sessions (an open transaction doing nothing included: what it
 * holds shows as others waiting), autovacuum and other background work, replication and the
 * backup tools (pg_dump, pg_dumpall, pg_basebackup by application name), LISTEN, and requests
 * waiting on their own client. Only kinds, counts and durations come back, never the text.
 */
export async function databaseQueriesCheck(
  db: Db,
  limits: QueryLimits = QUERY_LIMITS,
): Promise<CheckResult> {
  const { rows } = await sql<{
    words: (string | null)[] | null;
    running_ms: number | string | null;
    lock_wait_ms: number | string | null;
    blocking: number | string;
  }>`
    with busy as (
      select a.pid, a.wait_event_type, a.query_start,
             regexp_match(a.query, ${KIND_PATTERN}, 'i') as words
        from pg_stat_activity a
       where a.datname = current_database()
         and a.pid <> pg_backend_pid()
         and a.backend_type = 'client backend'
         and a.state = 'active'
         and coalesce(a.application_name, '') not in ('pg_dump', 'pg_dumpall', 'pg_basebackup')
         and coalesce(a.wait_event_type, '') <> 'Client'
         and a.query !~* '^[[:space:]]*(un)?listen[[:>:]]'
    )
    select b.words,
           extract(epoch from (clock_timestamp() - b.query_start)) * 1000 as running_ms,
           case when b.wait_event_type = 'Lock' then
             extract(epoch from (clock_timestamp() - coalesce(
               (select min(l.waitstart) from pg_locks l where l.pid = b.pid and not l.granted),
               b.query_start))) * 1000
           end as lock_wait_ms,
           (select count(*) from busy w
             where w.wait_event_type = 'Lock' and b.pid = any(pg_blocking_pids(w.pid))) as blocking
      from busy b
  `.execute(db);
  return queriesCheckFromSessions(
    rows.map((r) => ({
      kind: statementKind(r.words),
      runningMs: Math.max(0, Number(r.running_ms ?? 0)),
      lockWaitMs: r.lock_wait_ms === null ? null : Math.max(0, Number(r.lock_wait_ms)),
      blocking: Number(r.blocking),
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
