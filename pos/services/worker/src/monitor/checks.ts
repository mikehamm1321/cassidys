import { readdirSync, statfsSync, statSync } from 'node:fs';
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
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/health`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
    const body = (await res.json()) as { checks?: Record<string, string> };
    if (body.checks?.['database'] !== 'ok')
      return {
        id: 'hub',
        severity: 'critical',
        summary: 'The hub is running but cannot reach its database: terminals cannot save orders.',
      };
    return { id: 'hub', severity: 'ok', summary: 'The hub is answering' };
  } catch {
    return {
      id: 'hub',
      severity: 'critical',
      summary:
        'The hub does not answer: terminals cannot send orders. Check that the hub PC is on and restart the hub.',
    };
  }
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
  if (minutes > BACKUP_MAX_AGE_MINUTES)
    return {
      id: 'backups',
      severity: 'critical',
      summary: `The newest backup is ${String(minutes)} minutes old: backups have stopped. Orders since then would be lost if the hub's disk failed.`,
    };
  return { id: 'backups', severity: 'ok', summary: 'Backups are running' };
}
