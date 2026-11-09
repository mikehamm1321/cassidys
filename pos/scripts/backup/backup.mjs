#!/usr/bin/env node
// pg_dump the hub database to backups/<db>_<timestamp>.dump (custom format, compressed),
// write a SHA-256 sidecar, and prune old backups.
//   node --env-file-if-exists=.env scripts/backup/backup.mjs [--url <postgres url>] [--out backups] [--keep 288]
// Runs pg_dump natively when available, else inside the dev Docker container (M1-T14).
// Production scheduling (every 5 minutes + nightly off-site copy) is M10-T04.
import { createHash } from 'node:crypto';
import {
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { arg, assertLocal, detectRunner, parseDbUrl, run, timestampForFile } from './lib.mjs';
import { parseKeep } from './policy.mjs';

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('backup: pass --url or set DATABASE_URL');
  process.exit(78);
}
const outDir = resolve(String(arg('out', 'backups')));
const keepArg = arg('keep', undefined);
const keep = parseKeep(typeof keepArg === 'string' ? keepArg : undefined, 288);
const conn = parseDbUrl(url);
assertLocal(conn, 'backup'); // the shop hub is backed up by its own scheduled job (M10-T04), not from a dev box
const runner = detectRunner();

// Written as .partial, given its sidecar, then renamed: readers only ever see finished dumps.
const file = join(outDir, `${conn.database}_${timestampForFile()}.dump`);
const partial = `${file}.partial`;
const started = Date.now();
try {
  await run(runner, 'pg_dump', ['-d', conn.database, '-Fc', '--no-owner', '--no-acl'], conn, {
    stdoutFile: partial,
  });
} catch (error) {
  try {
    unlinkSync(partial);
  } catch {
    /* nothing written */
  }
  throw error;
}
const bytes = statSync(partial).size;
if (bytes === 0) {
  unlinkSync(partial);
  throw new Error('pg_dump produced an empty file');
}
const sha = createHash('sha256').update(readFileSync(partial)).digest('hex');
writeFileSync(`${file}.sha256`, `${sha}  ${file.split(/[\\/]/).pop()}\n`);
renameSync(partial, file);

// Retention: keep the newest N dumps for this database.
const dumps = readdirSync(outDir)
  .filter((f) => f.startsWith(`${conn.database}_`) && f.endsWith('.dump'))
  .sort()
  .reverse();
let pruned = 0;
for (const old of dumps.slice(keep)) {
  unlinkSync(join(outDir, old));
  try {
    unlinkSync(join(outDir, `${old}.sha256`));
  } catch {
    /* no sidecar */
  }
  pruned++;
}

console.log(`backup: ${conn.database} -> ${file}`);
console.log(
  `  ${(bytes / 1024).toFixed(1)} KiB, sha256 ${sha.slice(0, 12)}…, ${Date.now() - started} ms via ${runner.kind}; kept ${Math.min(dumps.length, keep)}, pruned ${pruned}`,
);
