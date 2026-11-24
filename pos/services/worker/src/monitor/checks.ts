import { readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckResult } from '@cassidys/domain';

/**
 * M10-T07: the monitor's checks that do not need the database. The monitor runs outside the
 * hub process, so it can say when the hub itself stops answering.
 */

/** The hub answers its health check, and can reach its database. */
export async function hubCheck(
  baseUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<CheckResult> {
  return (await askHub(baseUrl, options)).result;
}

/**
 * `hub`, and `hub-loop` from the same health answer (one request). A hub that does not answer
 * gives no `hub-loop` result, so that alert stays as it was (the `hub` alert says why).
 */
export async function hubChecks(
  baseUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<CheckResult[]> {
  const { result, body } = await askHub(baseUrl, options);
  return body === undefined ? [result] : [result, hubLoopCheck(body)];
}

async function askHub(
  baseUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<{ result: CheckResult; body?: unknown }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/health`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    // 503 is the hub answering `degraded` (its database is down): read why from the body.
    if (!res.ok && res.status !== 503) throw new Error(`HTTP ${String(res.status)}`);
    const body = (await res.json()) as { checks?: Record<string, string> };
    if (!res.ok && typeof body.checks?.['database'] !== 'string')
      throw new Error(`HTTP ${String(res.status)}`);
    if (body.checks?.['database'] !== 'ok')
      return {
        body,
        result: {
          id: 'hub',
          severity: 'critical',
          summary:
            'The hub is running but cannot reach its database: terminals cannot save orders.',
        },
      };
    return { body, result: { id: 'hub', severity: 'ok', summary: 'The hub is answering' } };
  } catch {
    return {
      result: {
        id: 'hub',
        severity: 'critical',
        summary:
          'The hub does not answer: terminals cannot send orders. Check that the hub PC is on and restart the hub.',
      },
    };
  }
}

/**
 * Support S0 "hub hanging": how late the hub's own loop ran (p99 over about the last minute,
 * GET /v1/health `eventLoopDelayMs`). While it is held up the hub answers nobody.
 */
export const HUB_LOOP_WARN_MS = 250;
export const HUB_LOOP_CRITICAL_MS = 1000;
/** One hold-up this long is worth telling, even when the hub kept up the rest of the minute. */
export const HUB_LOOP_STALL_MS = 5000;

/** `hub-loop` from a health answer; an older hub without the number is not an alert. */
export function hubLoopCheck(body: unknown): CheckResult {
  const delay =
    typeof body === 'object' && body !== null
      ? (body as { eventLoopDelayMs?: unknown }).eventLoopDelayMs
      : undefined;
  const p99 = numberField(delay, 'p99');
  const max = numberField(delay, 'max');
  if (p99 === undefined || max === undefined)
    return {
      id: 'hub-loop',
      severity: 'ok',
      summary: 'The hub does not report how late it runs (an older version)',
    };
  if (p99 < HUB_LOOP_WARN_MS) {
    // p99 only rises with lasting slowness: a single long freeze shows in `max` alone.
    if (max >= HUB_LOOP_STALL_MS)
      return {
        id: 'hub-loop',
        severity: 'warning',
        summary: `The hub stopped answering for ${(max / 1000).toFixed(1)} seconds, then carried on. Orders may have paused at the counter.`,
      };
    return { id: 'hub-loop', severity: 'ok', summary: 'The hub is keeping up' };
  }
  const critical = p99 >= HUB_LOOP_CRITICAL_MS;
  const seconds = (Math.max(p99, max) / 1000).toFixed(1);
  return {
    id: 'hub-loop',
    severity: critical ? 'critical' : 'warning',
    summary: `The hub is running slowly: it was held up for ${seconds} seconds. Orders may feel slow at the counter.${critical ? ' Restart the hub if it does not clear.' : ''}`,
  };
}

function numberField(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const n = (value as Record<string, unknown>)[key];
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

export type StatFs = (path: string) => { bsize: number; blocks: number; bavail: number };

const GIB = 1024 ** 3;
/** Free space below these is a warning, then critical (whichever limit is hit first). */
export const DISK_LIMITS = {
  warning: { percent: 10, bytes: 5 * GIB },
  critical: { percent: 5, bytes: 2 * GIB },
};

/** Risk R-12: a full disk stops the database, and with it the shop. */
export function diskCheck(paths: readonly string[], statfs: StatFs = statfsSync): CheckResult {
  let worst: CheckResult = { id: 'disk', severity: 'ok', summary: 'Disk space is fine' };
  for (const path of paths) {
    let fs;
    try {
      fs = statfs(path);
    } catch {
      return { id: 'disk', severity: 'warning', summary: `Cannot read free space on ${path}` };
    }
    const free = fs.bavail * fs.bsize;
    const percent = (fs.bavail / fs.blocks) * 100;
    const level = (['critical', 'warning'] as const).find(
      (l) => percent < DISK_LIMITS[l].percent || free < DISK_LIMITS[l].bytes,
    );
    if (level === undefined) continue;
    const result: CheckResult = {
      id: 'disk',
      severity: level,
      summary: `Only ${(free / GIB).toFixed(1)} GB (${percent.toFixed(0)}%) free on ${path}: the hub stops when the disk is full. Free some space or call support.`,
    };
    if (level === 'critical') return result;
    worst = result;
  }
  return worst;
}

/** The newest finished backup (one with its checksum file) is at most this old. */
export const BACKUP_MAX_AGE_MINUTES = 10;
/** A newest backup dated further in the future than this means the clock moved. */
export const CLOCK_SLACK_MINUTES = 5;

export function backupCheck(dir: string, database: string, now: Date): CheckResult {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return {
      id: 'backups',
      severity: 'critical',
      summary: `The backup folder ${dir} cannot be read`,
    };
  }
  const finished = new Set(names);
  const newest = names
    .filter(
      (n) => n.startsWith(`${database}_`) && n.endsWith('.dump') && finished.has(`${n}.sha256`),
    )
    .map((n) => statSync(join(dir, n)).mtimeMs)
    .sort((a, b) => b - a)[0];
  if (newest === undefined)
    return {
      id: 'backups',
      severity: 'critical',
      summary: 'There is no backup of the hub database',
    };
  const minutes = Math.floor((now.getTime() - newest) / 60_000);
  // Dated in the future: the clock was set back, so the age proves nothing (A8-10).
  if (-minutes > CLOCK_SLACK_MINUTES)
    return {
      id: 'backups',
      severity: 'warning',
      summary: `The newest backup is dated ${String(-minutes)} minutes in the future: the clock moved. Check the hub PC's date and time; backups cannot be judged until it is right.`,
    };
  if (minutes > BACKUP_MAX_AGE_MINUTES)
    return {
      id: 'backups',
      severity: 'critical',
      summary: `The newest backup is ${String(minutes)} minutes old: backups have stopped. Orders since then would be lost if the hub's disk failed.`,
    };
  const hold = retentionHold(dir, now);
  if (hold !== undefined)
    return {
      id: 'backups',
      severity: 'warning',
      summary: `Backup clean-up is on hold: the clock looks wrong (${hold}). Check the PC's date and time.`,
    };
  return { id: 'backups', severity: 'ok', summary: 'Backups are running' };
}

/** Written by backup clean-up next to the backups (scripts/backup/retention.mjs). */
export const RETENTION_STATUS_FILE = 'retention-status.json';
/** A status not rewritten for this long is left over, not current (clean-up runs every 5 minutes). */
export const RETENTION_STATUS_MAX_AGE_MS = 24 * 3_600_000;

/**
 * Why clean-up is held because of the clock, if it is. Unnoticed, the hold ends after 48 hours
 * and the old backups are deleted. Holds for other reasons (no backup, backups stopped) are
 * already critical above. A missing or damaged file says nothing.
 */
function retentionHold(dir: string, now: Date): string | undefined {
  let status: unknown;
  try {
    status = JSON.parse(readFileSync(join(dir, RETENTION_STATUS_FILE), 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof status !== 'object' || status === null) return undefined;
  const s = status as { held?: unknown; kind?: unknown; why?: unknown; checkedAt?: unknown };
  if (s.held !== true || s.kind !== 'clock') return undefined;
  const checked = typeof s.checkedAt === 'string' ? Date.parse(s.checkedAt) : NaN;
  if (Number.isNaN(checked) || Math.abs(now.getTime() - checked) > RETENTION_STATUS_MAX_AGE_MS)
    return undefined;
  return typeof s.why === 'string' && s.why !== '' ? s.why : 'no reason given';
}

/** A restore drill must have passed within this many days (it runs every night). */
export const DRILL_MAX_AGE_DAYS = 8;

/**
 * The nightly restore drill (scripts/backup/drill.mjs) appends one JSON line per run to
 * backups/drill-log.jsonl: { at, backup, elapsedMs, pass, problems }. A failed drill means a
 * backup may not restore, which nobody notices until the day it is needed. Damaged lines are
 * skipped.
 */
export function drillCheckFromLog(text: string, now: Date): CheckResult {
  const runs: { at: number; pass: boolean; problems: string[] }[] = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    try {
      const entry = JSON.parse(raw) as { at?: unknown; pass?: unknown; problems?: unknown };
      const at = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
      if (Number.isNaN(at) || typeof entry.pass !== 'boolean') continue;
      const problems = Array.isArray(entry.problems)
        ? entry.problems.filter((p): p is string => typeof p === 'string')
        : [];
      runs.push({ at, pass: entry.pass, problems });
    } catch {
      // a line cut short (the PC lost power while writing): skip it
    }
  }
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const last = runs.at(-1);
  if (last === undefined)
    return {
      id: 'restore-drill',
      severity: 'warning',
      summary:
        'No restore drill has run yet: nobody knows the backups restore. It runs every night at 03:30; to run it now: pnpm db:restore-drill',
    };
  if (!last.pass)
    return {
      id: 'restore-drill',
      severity: 'warning',
      summary: `The restore drill failed on ${day(last.at)}${last.problems.length > 0 ? ` (${last.problems.join('; ')})` : ''}: a backup may not restore. See docs/runbooks/backup-restore.md.`,
    };
  const lastPass = runs.filter((r) => r.pass).at(-1);
  if (lastPass === undefined || now.getTime() - lastPass.at > DRILL_MAX_AGE_DAYS * 86_400_000)
    return {
      id: 'restore-drill',
      severity: 'warning',
      summary: `No restore drill has passed in ${String(DRILL_MAX_AGE_DAYS)} days (last pass ${lastPass === undefined ? 'never' : day(lastPass.at)}): check the "CassidysPOS Restore drill" task.`,
    };
  return { id: 'restore-drill', severity: 'ok', summary: 'The last restore drill passed' };
}

/** drillCheckFromLog on the drill's log file; a missing file counts as no drill yet. */
export function drillCheck(file: string, now: Date): CheckResult {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // no drill has written the log yet
  }
  return drillCheckFromLog(text, now);
}
