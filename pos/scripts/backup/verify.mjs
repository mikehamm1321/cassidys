#!/usr/bin/env node
// M1-T14 proof: back up a database, restore it into a fresh scratch database, and
// compare exact per-table row counts. Exit 1 on any difference.
//   node --env-file-if-exists=.env scripts/backup/verify.mjs [--url <source url>] [--scratch <db name>]
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  arg,
  assertLocal,
  assertScratchName,
  detectRunner,
  envDatabase,
  parseDbUrl,
  psql,
  tableCounts,
} from './lib.mjs';

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('verify: pass --url or set DATABASE_URL');
  process.exit(78);
}
const source = parseDbUrl(url);
assertLocal(source, 'verify');
const scratchName = String(arg('scratch', `${source.database}_restore_check`));
assertScratchName('verify', scratchName, [source.database, envDatabase()]);
const runner = detectRunner();
const outDir = resolve('backups');

// 1. Backup (reuse the script so what we verify is what we ship).
execFileSync(
  process.execPath,
  [resolve('scripts/backup/backup.mjs'), '--url', url, '--out', outDir],
  { stdio: 'inherit' },
);
const newest = readdirSync(outDir)
  .filter((f) => f.startsWith(`${source.database}_`) && f.endsWith('.dump'))
  .sort()
  .pop();
if (!newest) throw new Error('verify: backup file not found');
const dump = join(outDir, newest);

// 2. Fresh scratch database.
await psql(runner, source, 'postgres', `drop database if exists "${scratchName}"`);
await psql(runner, source, 'postgres', `create database "${scratchName}"`);
const targetUrl = `postgres://${encodeURIComponent(source.user)}:${encodeURIComponent(source.password)}@${source.host}:${source.port}/${scratchName}`;
execFileSync(
  process.execPath,
  // A scratch copy compared row for row: the after-restore step would change it.
  [resolve('scripts/backup/restore.mjs'), '--file', dump, '--url', targetUrl, '--no-after-restore'],
  { stdio: 'inherit' },
);

// 3. Compare.
const before = await tableCounts(runner, source, source.database);
const after = await tableCounts(runner, source, scratchName);
const tables = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
let mismatches = 0;
console.log('\nverify: row counts (source vs restored)');
for (const t of tables) {
  const a = before[t] ?? 'missing';
  const b = after[t] ?? 'missing';
  const ok = a === b;
  if (!ok) mismatches++;
  console.log(
    `  ${ok ? 'OK  ' : 'DIFF'} ${t.padEnd(28)} ${String(a).padStart(8)} ${String(b).padStart(8)}`,
  );
}
await psql(runner, source, 'postgres', `drop database if exists "${scratchName}"`);
console.log(
  mismatches === 0
    ? `verify: PASS (${tables.length} tables identical)`
    : `verify: FAIL (${mismatches} table(s) differ)`,
);
process.exitCode = mismatches === 0 ? 0 : 1;
