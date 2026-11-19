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
//
// How (A8-01): the dump goes into a fresh <db>_restoring, never into the live database. There
// the migrations bring it up to this release, then the after-restore step (M10-T05e) runs:
// order numbers move on, sign-ins end, approvals lapse. Only when all of that worked is it
// swapped in by renaming, in one transaction; the replaced database is kept as
// <db>_before_restore_<time> on the hub and dropped on a dev PC. Any failure before the swap
// drops the scratch copy and leaves the live database exactly as it was. The backup time
// comes from the dump's name unless given. --no-after-restore (a scratch copy compared row
// for row) skips both the migrations and the after-restore step.
// Safety: refuses non-local hosts, and NODE_ENV=production without --hub. Use a scratch
// database name unless you mean it.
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
  restoreNames,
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
const names = restoreNames(conn.database);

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

const quoted = (name) => `'${name.replace(/'/g, "''")}'`;
const databaseExists = async (name = conn.database) =>
  (await psql(
    runner,
    conn,
    'postgres',
    `select 1 from pg_database where datname=${quoted(name)}`,
  )) === '1';

/**
 * The swap renames databases, which needs CREATEDB and ownership of the live one: checked
 * before anything is changed. Returns a reason, or undefined when it may.
 */
async function cannotSwap(exists) {
  const row = await psql(
    runner,
    conn,
    'postgres',
    `select r.rolsuper or r.rolcreatedb, r.rolsuper or coalesce((select d.datdba = r.oid from pg_database d where d.datname=${quoted(conn.database)}), true)
       from pg_roles r where r.rolname = current_user`,
  );
  const [canCreate, owns] = row.split('|');
  if (canCreate !== 't')
    return `the user ${conn.user} may not create databases (ALTER ROLE ${conn.user} CREATEDB)`;
  if (exists && owns !== 't')
    return `the user ${conn.user} does not own the database ${conn.database} (ALTER DATABASE ${conn.database} OWNER TO ${conn.user})`;
  return undefined;
}

/** The database CLI (packages/database) against `dbName`; true when it worked. */
function databaseCli(args, dbName) {
  const u = new URL(String(url));
  u.pathname = `/${dbName}`;
  const step = spawnSync(
    'pnpm',
    ['--filter', '@cassidys/database', 'exec', 'tsx', 'src/cli.ts', ...args],
    {
      cwd: resolve(import.meta.dirname, '../..'),
      env: { ...process.env, DATABASE_URL: u.toString() },
      stdio: 'inherit',
      shell: true,
    },
  );
  return step.status === 0;
}

const dropDatabase = (name) =>
  psql(runner, conn, 'postgres', `drop database if exists "${name}" with (force)`);

/**
 * Rename the restored copy into place in one transaction, after ending other sessions on both
 * (the hub is stopped; anything left is a stray tool). Either both renames happen or neither.
 */
async function swapIn(exists) {
  const renames = [
    ...(exists ? [`alter database "${conn.database}" rename to "${names.kept}"`] : []),
    `alter database "${names.scratch}" rename to "${conn.database}"`,
  ];
  for (let attempt = 1; ; attempt++) {
    await psql(
      runner,
      conn,
      'postgres',
      `select count(pg_terminate_backend(pid)) from pg_stat_activity where datname in (${quoted(conn.database)}, ${quoted(names.scratch)}) and pid <> pg_backend_pid()`,
    );
    try {
      await psql(runner, conn, 'postgres', `begin; ${renames.join('; ')}; commit`);
      return;
    } catch (error) {
      // A session that was just ending, or one that slipped in: try again shortly.
      if (attempt >= 5 || !/being accessed by other users/.test(String(error?.message)))
        throw error;
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
}

let safetyDumpFile;
let exists;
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
  const why = await cannotSwap(exists);
  if (why !== undefined) {
    console.error(`restore: ${why}: nothing was changed.`);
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
} else {
  exists = await databaseExists();
  if (!exists && !arg('create', false)) {
    console.error(
      `restore: the database ${conn.database} does not exist: pass --create to create it. Nothing was changed.`,
    );
    process.exit(1);
  }
  const why = await cannotSwap(exists);
  if (why !== undefined) {
    console.error(`restore: ${why}: nothing was changed.`);
    process.exit(1);
  }
}

/** Before the swap: drop the scratch copy, say the live database is as it was, exit. */
async function failBeforeSwap(what) {
  console.error(what);
  try {
    await dropDatabase(names.scratch);
  } catch (error) {
    console.error(
      `restore: could not drop the scratch database ${names.scratch} (${error instanceof Error ? error.message : String(error)}); the next restore drops it first.`,
    );
  }
  console.error(
    `restore: FAILED: ${conn.database} was not changed (the backup went into ${names.scratch}, which is removed). ` +
      (hub ? 'The hub can be started again as it was. ' : '') +
      'See docs/runbooks/disaster-recovery.md for what the message above means.',
  );
  process.exit(1);
}

const started = Date.now();
// A scratch copy left by a run that was cut off (power, Ctrl+C) is ours to drop.
await dropDatabase(names.scratch);
await psql(runner, conn, 'postgres', `create database "${names.scratch}"`);
try {
  await run(
    runner,
    'pg_restore',
    ['-d', names.scratch, '--no-owner', '--no-acl', '--exit-on-error'],
    { ...conn, database: names.scratch },
    { stdinFile: String(file) },
  );
} catch (err) {
  await failBeforeSwap(err instanceof Error ? err.message : String(err));
}
console.log(
  `restore: ${file} -> ${names.scratch} in ${Date.now() - started} ms via ${runner.kind}`,
);

// The after-restore step's queries are written for this release's schema, so the
// migrations come first (an older backup is brought forward here, before anyone sees it).
if (backupTakenAt !== undefined) {
  if (!databaseCli(['migrate'], names.scratch))
    await failBeforeSwap(
      'restore: the migrations failed on the restored copy. A message about a missing previously executed migration means the backup is from a newer release than this one.',
    );
  if (!databaseCli(['after-restore', '--backup-time', backupTakenAt], names.scratch))
    await failBeforeSwap('restore: the after-restore step failed on the restored copy.');
}

try {
  await swapIn(exists);
} catch (err) {
  await failBeforeSwap(
    `restore: could not swap the restored copy in (${err instanceof Error ? err.message : String(err)}).`,
  );
}
console.log(`restore: ${names.scratch} is now ${conn.database}`);
if (exists && !hub) {
  // A dev restore replaces its target, as it always has.
  await dropDatabase(names.kept);
}

if (hub) {
  console.log(`\nrestore: DONE. The database "${conn.database}" now holds:`);
  for (const line of describeDump(dumpInfo(), Date.now())) console.log(line);
  if (exists) console.log(`  the database as it was before is kept as: ${names.kept}`);
  if (safetyDumpFile) console.log(`  and saved in: ${safetyDumpFile}`);
  console.log('');
  for (const line of nextSteps(process.env, exists ? names.kept : undefined)) console.log(line);
}
