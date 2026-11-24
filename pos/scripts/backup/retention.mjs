// Backup retention in tiers, pure and testable. A dump every 5 minutes is kept for 48 hours,
// then one an hour to 7 days, then one a day to 30 days. Dumps taken before an upgrade or a
// restore (`pre-upgrade-<db>_...`, `pre-restore-<db>_...`) are kept 30 days whatever the tiers
// say. Guards keep evidence when something is wrong: the newest backup is never deleted, and
// nothing is deleted while the newest regular backup is over 24 hours old, or while the
// clock looks wrong (below).
//
// Clock guard (A8-04). A clock set 40 days ahead makes the dump just taken "fresh" and every
// real dump 40 days old, so the tiers would delete nearly all of them. Nothing is deleted
// while either holds:
// - the newest regular dump is dated over 24 hours (staleHours) after now (clock set back);
// - the regular dumps have a gap of over 24 hours, the dumps after it started under 48 hours
//   (keepAllHours) ago, and before the gap backups were running (at least 12 dumps in the 24
//   hours before it). A clock jump looks exactly like that; so does a hub that was off for
//   over a day, whose old dumps are kept 48 hours longer.
// With a dump every 5 minutes neither can happen: the gap is 5 minutes and dumps are not in
// the future. After 48 hours the tiers apply again, so a real stop is not held for ever.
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
  // `hold` is the short form the hub monitor shows ({ kind, brief }); see writeHoldStatus.
  const keepAll = (reason, hold) => ({
    keep: items.map((i) => ({ name: i.name, reason })),
    delete: [],
    held: reason,
    hold,
  });
  const newestRegular = items.find((i) => i.kind === 'regular');
  if (newestRegular === undefined)
    return keepAll('there is no regular backup: nothing deleted', {
      kind: 'no-backup',
      brief: 'there is no regular backup',
    });
  const staleMs = nowMs - newestRegular.at;
  if (staleMs > policy.staleHours * HOUR)
    return keepAll(
      `the newest backup ${newestRegular.name} is ${String(Math.floor(staleMs / HOUR))} hours old: backups have stopped, so nothing is deleted (evidence kept)`,
      {
        kind: 'stopped',
        brief: `the newest backup is ${String(Math.floor(staleMs / HOUR))} hours old`,
      },
    );

  const regular = items.filter((i) => i.kind === 'regular');
  const aheadMs = newestRegular.at - nowMs;
  if (aheadMs > policy.staleHours * HOUR)
    return keepAll(
      `the newest backup ${newestRegular.name} is dated ${String(Math.floor(aheadMs / HOUR))} hours in the future: the clock may have been set back, so nothing is deleted (check the PC's date and time)`,
      {
        kind: 'clock',
        brief: `the newest backup is dated ${String(Math.floor(aheadMs / HOUR))} hours in the future`,
      },
    );
  const gap = clockJump(regular, nowMs, policy);
  if (gap !== undefined)
    return keepAll(
      `backups jumped ${String(Math.floor(gap.ms / HOUR))} hours from ${gap.before.name} to ${gap.after.name}: the clock may have moved, or the hub was off; nothing is deleted until ${String(policy.keepAllHours)} hours after the jump (check the PC's date and time)`,
      {
        kind: 'clock',
        brief: `backups jumped ${String(Math.floor(gap.ms / HOUR))} hours; old backups are deleted from ${new Date(gap.after.at + policy.keepAllHours * HOUR).toISOString()}`,
      },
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
  return { keep, delete: remove, held: undefined, hold: undefined };
}

/** Dumps in the day before a gap that show backups were running normally (see the top). */
const RUNNING_DUMPS = 12;

/**
 * The newest gap of over staleHours between regular dumps (newest first), if it is under
 * keepAllHours old and backups were running before it. Returns { before, after, ms }.
 */
function clockJump(regular, nowMs, policy) {
  for (let i = 0; i + 1 < regular.length; i++) {
    const after = regular[i];
    if (nowMs - after.at > policy.keepAllHours * HOUR) return undefined;
    const before = regular[i + 1];
    const ms = after.at - before.at;
    if (ms <= policy.staleHours * HOUR) continue;
    const running = regular
      .slice(i + 1)
      .filter((r) => before.at - r.at < policy.staleHours * HOUR).length;
    return running >= RUNNING_DUMPS ? { before, after, ms } : undefined;
  }
  return undefined;
}

/** A dump still being written updates its file at least this often (a lock wait aside). */
export const PARTIAL_STALE_MS = 15 * 60_000;

/**
 * `<backup>.dump.partial` files of `database` not written to for PARTIAL_STALE_MS (three
 * backup intervals): left by a dump cut off by a full disk or a power cut. Names, oldest first.
 */
export function stalePartials(entries, database, nowMs, maxAgeMs = PARTIAL_STALE_MS) {
  return entries
    .filter(
      (e) =>
        e.name.endsWith('.dump.partial') &&
        backupKind(e.name.slice(0, -'.partial'.length), database) !== undefined &&
        nowMs - e.mtimeMs > maxAgeMs,
    )
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .map((e) => e.name);
}

/** Delete stale .partial files (they are never evidence). Returns { removed, failed }. */
export function removeStalePartials({ fs, database, nowMs, dryRun = false }) {
  const entries = fs.readdir().map((name) => ({ name, mtimeMs: fs.mtimeMs(name) }));
  const removed = [];
  const failed = [];
  for (const name of stalePartials(entries, database, nowMs)) {
    try {
      if (!dryRun) fs.unlink(name);
      removed.push(name);
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { removed, failed };
}

/** Next to the backups: whether clean-up is on hold, so the hub monitor can say so. */
export const HOLD_STATUS_FILE = 'retention-status.json';

/**
 * Record whether pruning is held (written to a temporary name, then renamed, so a reader
 * never sees half a file). `since` is kept from the file while the same kind of hold goes on.
 * Needs `fs.writeFile(name, text)`, `fs.rename(from, to)` and `fs.readFile(name)`; an
 * adapter without them writes nothing. Returns the status written, or undefined.
 */
export function writeHoldStatus(fs, plan, nowMs) {
  if (typeof fs.writeFile !== 'function' || typeof fs.rename !== 'function') return undefined;
  let previous;
  try {
    previous = JSON.parse(fs.readFile?.(HOLD_STATUS_FILE) ?? 'null');
  } catch {
    previous = undefined; // missing or cut short: start again
  }
  const at = new Date(nowMs).toISOString();
  const status =
    plan.hold === undefined
      ? { held: false, checkedAt: at }
      : {
          held: true,
          kind: plan.hold.kind,
          why: plan.hold.brief,
          since:
            previous?.held === true &&
            previous.kind === plan.hold.kind &&
            typeof previous.since === 'string'
              ? previous.since
              : at,
          checkedAt: at,
        };
  const temporary = `${HOLD_STATUS_FILE}.tmp`;
  fs.writeFile(temporary, `${JSON.stringify(status)}\n`);
  fs.rename(temporary, HOLD_STATUS_FILE);
  return status;
}

/**
 * Apply the plan to a folder. `fs` is { readdir(): names, mtimeMs(name), unlink(name) },
 * plus readFile/writeFile/rename for the hold status (writeHoldStatus).
 * A dry run returns the same plan and deletes nothing. Each deleted dump's .sha256 sidecar
 * goes with it. A dump that cannot be deleted (held open) is listed in `failed`. Stale
 * `.partial` files (`partials`) are removed first, held or not.
 */
export function pruneBackups({ fs, database, nowMs, dryRun = false, policy = RETENTION }) {
  // Stale .partial files go even when pruning is held: a full disk must not stay full.
  const partials = removeStalePartials({ fs, database, nowMs, dryRun });
  const entries = fs.readdir().map((name) => ({ name, mtimeMs: fs.mtimeMs(name) }));
  const plan = planRetention(entries, database, nowMs, policy);
  const failed = [...partials.failed];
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
  // A hold nobody sees ends with old backups deleted 48 hours later: tell the monitor.
  // A status that cannot be written must not stop the clean-up itself.
  let statusError;
  if (!dryRun)
    try {
      writeHoldStatus(fs, plan, nowMs);
    } catch (error) {
      statusError = `${HOLD_STATUS_FILE}: ${error instanceof Error ? error.message : String(error)}`;
    }
  return { ...plan, partials: partials.removed, failed, statusError };
}
