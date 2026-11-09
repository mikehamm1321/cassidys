#!/usr/bin/env node
// Restore a pg_dump custom-format file into a LOCAL database.
//   node scripts/backup/restore.mjs --file backups/x.dump --url postgres://u:p@localhost:5432/<target> [--create]
//     [--backup-time <ISO>] [--no-after-restore]
// After the restore it runs the after-restore step (M10-T05e): order numbers move on, sign-ins
// end, approvals lapse. The backup time comes from the dump's name unless given.
// Safety: refuses non-local hosts and NODE_ENV=production. The target is wiped
// first (--clean --if-exists). Use a scratch database name unless you mean it.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { arg, assertLocal, detectRunner, parseDbUrl, psql, run } from './lib.mjs';
import { backupTimeFromName } from './policy.mjs';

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

// The after-restore step needs to know when the backup started: checked before anything is
// wiped. From --backup-time (ISO with Z or an offset) or the dump's name.
let backupTakenAt;
if (arg('no-after-restore', false) !== true) {
  const given = arg('backup-time', undefined);
  const at =
    typeof given === 'string'
      ? /(Z|[+-]\d{2}:\d{2})$/.test(given)
        ? new Date(given)
        : undefined
      : backupTimeFromName(String(file));
  if (at === undefined || Number.isNaN(at.getTime())) {
    console.error(
      'restore: the backup time is unknown: pass --backup-time <ISO ending in Z or an offset> (docs/runbooks/backup-restore.md)',
    );
    process.exit(2);
  }
  backupTakenAt = at.toISOString();
}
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

// M10-T05e: before anyone takes orders on the restored database, move order numbers past
// any already printed, end sign-ins and lapse approvals. Skip only for a scratch copy.
if (backupTakenAt !== undefined) {
  const step = spawnSync(
    'pnpm',
    [
      '--filter',
      '@cassidys/database',
      'exec',
      'tsx',
      'src/cli.ts',
      'after-restore',
      '--backup-time',
      backupTakenAt,
    ],
    {
      cwd: resolve(import.meta.dirname, '../..'),
      env: { ...process.env, DATABASE_URL: String(url) },
      stdio: 'inherit',
      shell: true,
    },
  );
  if (step.status !== 0) {
    console.error('restore: the after-restore step failed: do not take orders until it has run');
    process.exit(1);
  }
}
