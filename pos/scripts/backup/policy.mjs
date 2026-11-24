// M10-T04 backup policy, pure and testable: how fresh the newest backup is, sealing a copy
// for off-site storage (AES-256-GCM), and the restore drill's verdict against the RTO.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Default: backups every 5 minutes, so one older than 10 minutes means a missed run. */
export const MAX_AGE_MINUTES = 10;
/** A newest backup dated further in the future than this means the clock moved (A8-10). */
export const CLOCK_SLACK_MINUTES = 5;
/** BLUEPRINT §15.3: the shop is back within 15 minutes of deciding to restore. */
export const RTO_MINUTES = 15;

/**
 * The newest finished dump of `database` among directory entries ({ name, mtimeMs }). A dump
 * is finished once its SHA-256 sidecar exists: `backup` writes `<name>.dump.partial`, then
 * the sidecar, then renames, so a dump still being written is never picked.
 */
export function newestBackup(entries, database) {
  const names = new Set(entries.map((e) => e.name));
  return entries
    .filter(
      (e) =>
        e.name.startsWith(`${database}_`) &&
        e.name.endsWith('.dump') &&
        names.has(`${e.name}.sha256`),
    )
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))[0];
}

/** A `--keep` count: a whole number of at least 1 (a typo must never delete everything). */
export function parseKeep(value, fallback) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`--keep must be a whole number of at least 1, got ${String(value)}`);
  return n;
}

/**
 * When a dump started, from its name (`<db>_2026-11-10_02-56-00Z.dump`, written by `backup`
 * before pg_dump runs), as a Date; undefined for any other name.
 */
export function backupTimeFromName(name) {
  const m = /_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})Z\.dump$/.exec(name);
  if (m === null) return undefined;
  const at = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** Is the newest backup recent enough? A missing backup is never OK. */
export function backupStatus(entries, database, nowMs, maxAgeMinutes = MAX_AGE_MINUTES) {
  const newest = newestBackup(entries, database);
  if (newest === undefined)
    return { ok: false, message: `No backup of ${database} found`, ageMinutes: null };
  const ageMinutes = Math.floor((nowMs - newest.mtimeMs) / 60_000);
  // A dump dated in the future means the clock was set back: its age says nothing.
  if (-ageMinutes > CLOCK_SLACK_MINUTES)
    return {
      ok: false,
      file: newest.name,
      ageMinutes,
      message: `Newest backup ${newest.name} is dated ${String(-ageMinutes)} min in the future: the clock moved. Check the PC's date and time`,
    };
  const ok = ageMinutes <= maxAgeMinutes;
  return {
    ok,
    file: newest.name,
    ageMinutes,
    message: ok
      ? `Newest backup ${newest.name} is ${String(ageMinutes)} min old`
      : `Newest backup ${newest.name} is ${String(ageMinutes)} min old (more than ${String(maxAgeMinutes)}): backups have stopped`,
  };
}

const MAGIC = Buffer.from('CPB1'); // Cassidy's POS backup, format 1

/** A 32-byte key from a file holding 64 hex characters (written by `seal --new-key`). */
export function readKey(file) {
  const hex = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('Backup key must be 64 hex characters');
  return Buffer.from(hex, 'hex');
}

export function newKeyHex() {
  return randomBytes(32).toString('hex');
}

/** Encrypt and authenticate a backup for off-site storage: MAGIC, IV, tag, ciphertext. */
export function seal(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** Decrypt a sealed backup; throws if it was altered or the key is wrong. */
export function unseal(sealed, key) {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(MAGIC))
    throw new Error('Not a sealed backup');
  const iv = sealed.subarray(4, 16);
  const tag = sealed.subarray(16, 32);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
}

/** The restore drill passes when the restore checks out and fits the RTO. */
export function drillVerdict({ elapsedMs, checksOk, rtoMinutes = RTO_MINUTES }) {
  const minutes = elapsedMs / 60_000;
  const pass = checksOk && minutes <= rtoMinutes;
  return {
    pass,
    // Restore time into a running Postgres; a full recovery also opens a sealed copy or
    // reinstalls and repoints the hub, which the disaster-recovery runbook drills separately.
    message: `${pass ? 'PASS' : 'FAIL'}: restore time ${minutes.toFixed(1)} min (target ${String(rtoMinutes)})${checksOk ? '' : '; the restored data did not check out'}`,
  };
}
