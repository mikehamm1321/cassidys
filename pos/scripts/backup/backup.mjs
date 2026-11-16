#!/usr/bin/env node
// pg_dump the hub database to backups/<db>_<timestamp>.dump (custom format, compressed),
// write a SHA-256 sidecar, and prune old backups in tiers (retention.mjs).
//   node --env-file-if-exists=.env scripts/backup/backup.mjs [--url <postgres url>] [--out backups]
//     [--label pre-upgrade] [--keep-all-hours 48]
// `--label pre-upgrade` names the dump pre-upgrade-<db>_<timestamp>.dump (upgrade.ps1): kept
// 30 days whatever the tiers say. Finds pg_dump with pg-tools.mjs (PG_BIN, PATH, the Windows
// PostgreSQL folders; the dev Docker container off production only).
import { join, resolve } from 'node:path';
import {
  arg,
  assertLocal,
  detectRunner,
  folderFs,
  parseDbUrl,
  timestampForFile,
  writeDump,
} from './lib.mjs';
import { parseKeepAllHours, pruneBackups, RETENTION } from './retention.mjs';

const LABELS = ['pre-upgrade'];

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('backup: pass --url or set DATABASE_URL');
  process.exit(78);
}
const outDir = resolve(String(arg('out', 'backups')));
const label = arg('label', undefined);
if (label !== undefined && !LABELS.includes(String(label))) {
  console.error(`backup: --label must be one of ${LABELS.join(', ')}`);
  process.exit(2);
}
if (arg('keep', undefined) !== undefined)
  // An old schedule may still pass --keep: never stop backing up over it.
  console.error(
    'backup: --keep is no longer used (backups are kept in tiers: docs/runbooks/backup-restore.md)',
  );
const keepAllArg = arg('keep-all-hours', undefined);
const policy = {
  ...RETENTION,
  keepAllHours: parseKeepAllHours(typeof keepAllArg === 'string' ? keepAllArg : undefined),
};
const conn = parseDbUrl(url);
assertLocal(conn, 'backup'); // the shop hub is backed up by its own scheduled job (M10-T04), not from a dev box
const runner = detectRunner();

const started = Date.now();
const prefix = label === undefined ? '' : `${String(label)}-`;
const { file, bytes, sha } = await writeDump(
  runner,
  conn,
  join(outDir, `${prefix}${conn.database}_${timestampForFile()}.dump`),
);

const pruned = pruneBackups({
  fs: folderFs(outDir),
  database: conn.database,
  nowMs: Date.now(),
  policy,
});

console.log(`backup: ${conn.database} -> ${file}`);
console.log(
  `  ${(bytes / 1024).toFixed(1)} KiB, sha256 ${sha.slice(0, 12)}…, ${Date.now() - started} ms via ${runner.kind}; kept ${String(pruned.keep.length)}, pruned ${String(pruned.delete.length - pruned.failed.length)}`,
);
if (pruned.held) console.log(`  retention: ${pruned.held}`);
for (const f of pruned.failed) console.error(`backup: could not delete ${f}`);
