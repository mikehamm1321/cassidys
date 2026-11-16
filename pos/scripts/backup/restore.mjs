#!/usr/bin/env node
// Restore a pg_dump custom-format file into a LOCAL database.
//
// On the shop hub (hub mode; docs/runbooks/disaster-recovery.md):
//   pnpm db:restore -- --hub --file backups\<file>.dump [--confirm <database name>] [--no-safety-dump]
// replaces the database in DATABASE_URL (or --url). Allowed under NODE_ENV=production only
// with --hub, only while the hub is stopped, only after the database name is typed (or given
// with --confirm, for the drill), and it first saves the current database as
// backups\pre-restore-<db>_<time>.dump (unless the database does not exist, or
// --no-safety-dump because it cannot be read). Decisions: restore-plan.mjs.
//
// On a dev PC:
//   node scripts/backup/restore.mjs --file backups/x.dump --url postgres://u:p@localhost:5432/<target> [--create]
//     [--backup-time <ISO>] [--no-after-restore]
// After the restore it runs the after-restore step (M10-T05e): order numbers move on, sign-ins
// end, approvals lapse. The backup time comes from the dump's name unless given.
// Safety: refuses non-local hosts, and NODE_ENV=production without --hub. The target is wiped
// first (--clean --if-exists). Use a scratch database name unless you mean it.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  arg,
  assertLocal,
  detectRunner,
  parseDbUrl,
  psql,
  run,
  timestampForFile,
  writeDump,
} from './lib.mjs';
import { backupTimeFromName } from './policy.mjs';
import {
  decideRestore,
  describeDump,
  hubProbeTargets,
  nextSteps,
  safetyDumpName,
} from './restore-plan.mjs';

const hub = arg('hub', false) === true;
const file = arg('file');
const url = arg('url', hub ? process.env.DATABASE_URL : undefined);
if (!file || file === true || !url || url === true) {
  console.error(
    hub
      ? 'restore: usage --hub --file <dump> [--confirm <database name>] [--no-safety-dump] (the database is DATABASE_URL in .env, or --url)'
      : 'restore: usage --file <dump> --url <postgres url of the target database> [--create]   (on the hub: --hub --file <dump>)',
  );
  process.exit(2);
}
if (!existsSync(String(file))) {
  console.error(`restore: no such file ${file}`);
  process.exit(2);
}
const noAfterRestore = arg('no-after-restore', false) === true;
if (!hub) {
  const d = decideRestore({ hub: false, nodeEnv: process.env.NODE_ENV });
  if (!d.ok) {
    console.error(d.message);
    process.exit(1);
  }
}
const conn = parseDbUrl(String(url));
assertLocal(conn, 'restore');

// The after-restore step needs to know when the backup started: checked before anything is
// wiped. From --backup-time (ISO with Z or an offset) or the dump's name.
let backupTakenAt;
if (!noAfterRestore) {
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
const dumpInfo = () => {
  const s = statSync(String(file));
  return { path: resolve(String(file)), bytes: s.size, mtimeMs: s.mtimeMs };
};

/** Does anything answer on host:port? true, false (refused), undefined (could not tell). */
function answers({ host, port }) {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const finish = (value) => {
      socket.destroy();
      done(value);
    };
    socket.setTimeout(3000, () => finish(undefined));
    socket.once('connect', () => finish(true));
    socket.once('error', (err) => finish(err.code === 'ECONNREFUSED' ? false : undefined));
  });
}

const databaseExists = async () =>
  (await psql(
    runner,
    conn,
    'postgres',
    `select 1 from pg_database where datname='${conn.database.replace(/'/g, "''")}'`,
  )) === '1';

let safetyDumpFile;
if (hub) {
  let hubAnswering = false;
  let hubAddress;
  for (const target of hubProbeTargets(process.env)) {
    const a = await answers(target);
    if (a !== false) {
      hubAnswering = a;
      hubAddress = `${target.host}:${String(target.port)}`;
      break;
    }
  }
  let exists;
  try {
    exists = await databaseExists();
  } catch (error) {
    console.error(
      `restore: the database server on ${conn.host}:${conn.port} does not answer (${error instanceof Error ? error.message : String(error)}). Start the PostgreSQL service first; nothing was changed.`,
    );
    process.exit(1);
  }
  const input = {
    hub: true,
    nodeEnv: process.env.NODE_ENV,
    hubAnswering,
    hubAddress,
    confirmation: typeof arg('confirm') === 'string' ? arg('confirm') : undefined,
    database: conn.database,
    databaseExists: exists,
    noSafetyDump: arg('no-safety-dump', false) === true,
    noAfterRestore,
  };
  let d = decideRestore(input);
  if (!d.ok && d.code !== 'not-confirmed') {
    console.error(d.message);
    process.exit(1);
  }
  console.log(
    `restore (hub mode): this REPLACES the database "${conn.database}" on ${conn.host}:${conn.port} with:`,
  );
  for (const line of describeDump(dumpInfo(), Date.now())) console.log(line);
  if (!d.ok && input.confirmation === undefined && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const typed = await rl.question(`Type the database name (${conn.database}) to go on: `);
    rl.close();
    d = decideRestore({ ...input, confirmation: typed });
  }
  if (!d.ok) {
    console.error(d.message);
    process.exit(1);
  }
  for (const w of d.warnings) console.log(`\n!!! ${w}\n`);
  if (d.safetyDump) {
    safetyDumpFile = join(
      resolve(String(arg('out', 'backups'))),
      safetyDumpName(conn.database, timestampForFile()),
    );
    try {
      const saved = await writeDump(runner, conn, safetyDumpFile);
      console.log(
        `restore: saved the current database first: ${saved.file} (${(saved.bytes / 1024 / 1024).toFixed(1)} MB)`,
      );
    } catch (error) {
      console.error(
        `restore: the safety copy of the current database failed (${error instanceof Error ? error.message : String(error)}): nothing was changed. ` +
          'If that database cannot be read at all, run again with --no-safety-dump.',
      );
      process.exit(1);
    }
  }
  if (!exists) {
    await psql(runner, conn, 'postgres', `create database "${conn.database}"`);
    console.log(`restore: created database ${conn.database}`);
  }
} else if (arg('create', false)) {
  if (!(await databaseExists())) {
    await psql(runner, conn, 'postgres', `create database "${conn.database}"`);
    console.log(`restore: created database ${conn.database}`);
  }
}

const started = Date.now();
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
  if (hub)
    console.error(
      `restore: FAILED part way: the database ${conn.database} may be half restored. Do not start the hub. ` +
        (safetyDumpFile ? `The database as it was is in ${safetyDumpFile}.` : ''),
    );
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

if (hub) {
  console.log(`\nrestore: DONE. The database "${conn.database}" now holds:`);
  for (const line of describeDump(dumpInfo(), Date.now())) console.log(line);
  if (safetyDumpFile) console.log(`  the database as it was before: ${safetyDumpFile}`);
  console.log('');
  for (const line of nextSteps(process.env)) console.log(line);
}
