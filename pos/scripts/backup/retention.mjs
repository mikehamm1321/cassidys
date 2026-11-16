// Backup retention in tiers, pure and testable. A dump every 5 minutes is kept for 48 hours,
// then one an hour to 7 days, then one a day to 30 days. Dumps taken before an upgrade or a
// restore (`pre-upgrade-<db>_...`, `pre-restore-<db>_...`) are kept 30 days whatever the tiers
// say. Two guards keep evidence when something is wrong: the newest backup is never deleted,
// and nothing is deleted while the newest regular backup is over 24 hours old.
//
// Buckets are whole UTC hours and days of each dump's start time (from its name), so a run
// never changes its mind about a file it kept: pruning twice deletes nothing the second time.
import { backupTimeFromName } from './policy.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const RETENTION = {
  keepAllHours: 48,
  hourlyDays: 7,
  dailyDays: 30,
  protectedDays: 30,
  staleHours: 24,
};
export const PROTECTED_PREFIXES = ['pre-upgrade-', 'pre-restore-'];

/** 'regular', 'protected' or undefined (not a finished backup of `database`). */
export function backupKind(name, database) {
  if (!name.endsWith('.dump')) return undefined;
  if (name.startsWith(`${database}_`)) return 'regular';
  return PROTECTED_PREFIXES.some((p) => name.startsWith(`${p}${database}_`))
    ? 'protected'
    : undefined;
}

/** `--keep-all-hours`: a whole number of hours, at least 1 and under the 7-day hourly tier. */
export function parseKeepAllHours(value) {
  if (value === undefined) return RETENTION.keepAllHours;
  const n = Number(value);
  if (value === '' || !Number.isInteger(n) || n < 1 || n >= RETENTION.hourlyDays * 24)
    throw new Error(
      `--keep-all-hours must be a whole number from 1 to ${String(RETENTION.hourlyDays * 24 - 1)}, got ${String(value)}`,
    );
  return n;
}

const newer = (a, b) => b.at - a.at || b.name.localeCompare(a.name);

/**
 * Which backups to keep and which to delete. `entries` are directory entries
 * ({ name, mtimeMs }); other files are ignored. Returns { keep, delete, held } where keep and
 * delete are [{ name, reason }] and `held` explains why nothing at all is deleted.
 */
export function planRetention(entries, database, nowMs, policy = RETENTION) {
  const items = entries
    .map((e) => ({
      name: e.name,
      kind: backupKind(e.name, database),
      at: backupTimeFromName(e.name)?.getTime() ?? e.mtimeMs,
    }))
    .filter((i) => i.kind !== undefined)
    .sort(newer);
  const keepAll = (reason) => ({
    keep: items.map((i) => ({ name: i.name, reason })),
    delete: [],
    held: reason,
  });
  const newestRegular = items.find((i) => i.kind === 'regular');
  if (newestRegular === undefined) return keepAll('there is no regular backup: nothing deleted');
  const staleMs = nowMs - newestRegular.at;
  if (staleMs > policy.staleHours * HOUR)
    return keepAll(
      `the newest backup ${newestRegular.name} is ${String(Math.floor(staleMs / HOUR))} hours old: backups have stopped, so nothing is deleted (evidence kept)`,
    );

  const newestAll = items[0];
  const seenHours = new Set();
  const seenDays = new Set();
  const keep = [];
  const remove = [];
  // Newest first, so the first dump met in a bucket is the newest of that bucket.
  for (const i of items) {
    const age = nowMs - i.at;
    let reason;
    let kept = true;
    if (i === newestAll || i === newestRegular) reason = 'the newest backup';
    else if (i.kind === 'protected') {
      kept = age <= policy.protectedDays * DAY;
      reason = kept
        ? `taken before an upgrade or restore, kept ${String(policy.protectedDays)} days`
        : `taken before an upgrade or restore, over ${String(policy.protectedDays)} days old`;
    } else if (age <= policy.keepAllHours * HOUR)
      reason = `from the last ${String(policy.keepAllHours)} hours`;
    else if (age <= policy.hourlyDays * DAY) {
      const bucket = Math.floor(i.at / HOUR);
      kept = !seenHours.has(bucket);
      seenHours.add(bucket);
      reason = kept ? 'the newest of its hour' : 'another dump of the same hour is kept';
    } else if (age <= policy.dailyDays * DAY) {
      const bucket = Math.floor(i.at / DAY);
      kept = !seenDays.has(bucket);
      seenDays.add(bucket);
      reason = kept ? 'the newest of its day' : 'another dump of the same day is kept';
    } else {
      kept = false;
      reason = `over ${String(policy.dailyDays)} days old`;
    }
    (kept ? keep : remove).push({ name: i.name, reason });
  }
  return { keep, delete: remove, held: undefined };
}

/**
 * Apply the plan to a folder. `fs` is { readdir(): names, mtimeMs(name), unlink(name) }.
 * A dry run returns the same plan and deletes nothing. Each deleted dump's .sha256 sidecar
 * goes with it. A dump that cannot be deleted (held open) is listed in `failed`.
 */
export function pruneBackups({ fs, database, nowMs, dryRun = false, policy = RETENTION }) {
  const entries = fs.readdir().map((name) => ({ name, mtimeMs: fs.mtimeMs(name) }));
  const plan = planRetention(entries, database, nowMs, policy);
  const failed = [];
  if (!dryRun)
    for (const d of plan.delete) {
      try {
        fs.unlink(d.name);
      } catch (error) {
        failed.push(`${d.name}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      try {
        fs.unlink(`${d.name}.sha256`);
      } catch {
        /* no sidecar */
      }
    }
  return { ...plan, failed };
}
