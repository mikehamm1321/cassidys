#!/usr/bin/env node
// Show (--dry-run) or apply the backup retention tiers (retention.mjs) without taking a dump.
// `backup` prunes the same way after every dump; this is for looking before it does.
//   node --env-file-if-exists=.env scripts/backup/prune.mjs [--dry-run] [--url <postgres url>] [--out backups] [--keep-all-hours 48]
import { resolve } from 'node:path';
import { arg, folderFs, parseDbUrl } from './lib.mjs';
import { parseKeepAllHours, pruneBackups, RETENTION } from './retention.mjs';

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('prune: pass --url or set DATABASE_URL');
  process.exit(78);
}
const dir = resolve(String(arg('out', 'backups')));
const dryRun = arg('dry-run', false) === true;
const keepAllArg = arg('keep-all-hours', undefined);
const policy = {
  ...RETENTION,
  keepAllHours: parseKeepAllHours(typeof keepAllArg === 'string' ? keepAllArg : undefined),
};
const { database } = parseDbUrl(String(url));
const r = pruneBackups({ fs: folderFs(dir), database, nowMs: Date.now(), dryRun, policy });
for (const d of r.delete)
  console.log(`${dryRun ? 'would delete' : 'deleted'}  ${d.name}  (${d.reason})`);
for (const name of r.partials)
  console.log(`${dryRun ? 'would delete' : 'deleted'}  ${name}  (an unfinished dump)`);
if (r.held) console.log(`prune: ${r.held}`);
for (const f of r.failed) console.error(`prune: could not delete ${f}`);
console.log(
  `prune: ${String(r.keep.length)} kept, ${String(r.delete.length - r.failed.length)} ${dryRun ? 'would be deleted (dry run: nothing deleted)' : 'deleted'} in ${dir}`,
);
process.exitCode = r.failed.length === 0 ? 0 : 1;
