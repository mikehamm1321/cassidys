#!/usr/bin/env node
// Restore a pg_dump custom-format file into a LOCAL database.
//   node scripts/backup/restore.mjs --file backups/x.dump --url postgres://u:p@localhost:5432/<target> [--create]
// Safety: refuses non-local hosts and NODE_ENV=production. The target is wiped
// first (--clean --if-exists). Use a scratch database name unless you mean it.
import { existsSync } from 'node:fs';
import { arg, assertLocal, detectRunner, parseDbUrl, psql, run } from './lib.mjs';

const file = arg('file');
const url = arg('url');
if (!file || file === true || !url || url === true) {
  console.error(
    'restore: usage --file <dump> --url <postgres url of the target database> [--create]',
  );
  process.exit(2);
}
if (!existsSync(String(file))) {
  console.error(`restore: no such file ${file}`);
  process.exit(2);
}
if (process.env.NODE_ENV === 'production') {
  console.error('restore: refusing to run with NODE_ENV=production (use the DR runbook)');
  process.exit(1);
}
const conn = parseDbUrl(String(url));
assertLocal(conn, 'restore');
const runner = detectRunner();

if (arg('create', false)) {
  const exists = await psql(
    runner,
    conn,
    'postgres',
    `select 1 from pg_database where datname='${conn.database.replace(/'/g, "''")}'`,
  );
  if (exists !== '1') {
    await psql(runner, conn, 'postgres', `create database "${conn.database}"`);
    console.log(`restore: created database ${conn.database}`);
  }
}

const started = Date.now();
// pg_restore returns non-zero for ignorable warnings (e.g. missing objects on --clean);
// treat exit 1 with "errors ignored" as success but surface the message.
try {
  await run(
    runner,
    'pg_restore',
    ['-d', conn.database, '--clean', '--if-exists', '--no-owner', '--no-acl', '--exit-on-error'],
    conn,
    { stdinFile: String(file) },
  );
} catch (err) {
  console.error(String(err.message));
  process.exit(1);
}
console.log(
  `restore: ${file} -> ${conn.database} in ${Date.now() - started} ms via ${runner.kind}`,
);
