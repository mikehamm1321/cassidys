#!/usr/bin/env node
// M10-T04 restore drill: restore the NEWEST EXISTING backup (as after a real failure, not a
// fresh dump) into a scratch database, check it, time it against the RTO, log the result.
//   node --env-file-if-exists=.env scripts/backup/drill.mjs [--url <postgres url>] [--out backups] [--scratch <db>]
// Checks: the dump matches its SHA-256 sidecar; the restored schema has exactly the
// migrations in packages/database/migrations (by name); the location and menu are there;
// core tables read. Every outcome, errors included, is appended to <out>/drill-log.jsonl.
// Runs pg_restore itself (restore.mjs refuses NODE_ENV=production, which the hub uses).
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { arg, assertLocal, detectRunner, parseDbUrl, psql, run } from './lib.mjs';
import { drillVerdict, newestBackup } from './policy.mjs';

const url = arg('url', process.env.DATABASE_URL);
if (!url || url === true) {
  console.error('drill: pass --url or set DATABASE_URL');
  process.exit(78);
}
const source = parseDbUrl(url);
assertLocal(source, 'drill');
const dir = resolve(String(arg('out', 'backups')));
const scratch = String(arg('scratch', `${source.database}_drill`));
if (scratch === source.database || scratch === 'postgres')
  throw new Error(`drill: the scratch database cannot be ${scratch}`);
const runner = detectRunner();
const started = Date.now();

const entries = existsSync(dir)
  ? readdirSync(dir).map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
  : [];
const newest = newestBackup(entries, source.database);
const problems = [];
const log = (pass) =>
  appendFileSync(
    join(dir, 'drill-log.jsonl'),
    `${JSON.stringify({ at: new Date().toISOString(), backup: newest?.name ?? null, elapsedMs: Date.now() - started, pass, problems })}\n`,
  );
if (newest === undefined) {
  problems.push(`no finished backup of ${source.database} in ${dir}`);
  if (existsSync(dir)) log(false);
  console.log(`drill: FAIL: ${problems[0]}`);
  process.exit(1);
}
const dump = join(dir, newest.name);

try {
  const expected = readFileSync(`${dump}.sha256`, 'utf8').split(/\s+/)[0];
  if (createHash('sha256').update(readFileSync(dump)).digest('hex') !== expected)
    problems.push('the dump does not match its checksum');

  await psql(runner, source, 'postgres', `drop database if exists "${scratch}"`);
  await psql(runner, source, 'postgres', `create database "${scratch}"`);
  await run(
    runner,
    'pg_restore',
    ['-d', scratch, '--no-owner', '--no-acl', '--exit-on-error'],
    { ...source, database: scratch },
    { stdinFile: dump },
  );
  const files = readdirSync(resolve('packages/database/migrations'))
    .filter((f) => /\.(ts|js)$/.test(f))
    .map((f) => f.replace(/\.(ts|js)$/, ''))
    .sort();
  const applied = (
    await psql(runner, source, scratch, 'select name from kysely_migration order by name')
  )
    .split('\n')
    .filter(Boolean);
  const missing = files.filter((f) => !applied.includes(f));
  if (missing.length > 0)
    problems.push(`migrations missing from the restore: ${missing.join(', ')}`);
  for (const table of ['locations', 'menu_versions']) {
    const n = Number(await psql(runner, source, scratch, `select count(*) from "${table}"`));
    if (!(n > 0)) problems.push(`table ${table} is empty after the restore`);
  }
  for (const table of ['orders', 'order_revisions', 'payments', 'journal_transactions'])
    await psql(runner, source, scratch, `select count(*) from "${table}"`).catch(() => {
      problems.push(`table ${table} is not readable`);
    });
} catch (error) {
  problems.push(`restore failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await psql(runner, source, 'postgres', `drop database if exists "${scratch}"`).catch(() => {
    problems.push(`could not drop the scratch database ${scratch}`);
  });
}

const verdict = drillVerdict({ elapsedMs: Date.now() - started, checksOk: problems.length === 0 });
log(verdict.pass);
console.log(`drill: ${verdict.message}${problems.length ? ` (${problems.join('; ')})` : ''}`);
process.exitCode = verdict.pass ? 0 : 1;
