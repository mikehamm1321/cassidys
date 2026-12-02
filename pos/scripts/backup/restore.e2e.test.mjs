// Job 1 end to end: `restore.mjs --hub` really restores a small dump into a database, takes a
// pre-restore safety dump when there is a database to save, and refuses while something
// answers on the hub's port, without --hub under NODE_ENV=production, and on a wrong name.
// Needs TEST_DATABASE_URL and TEST_DATABASE_SUFFIX (its databases end in the suffix, so it
// never touches another checkout's or the dev database). Skipped otherwise.
//
// The child runs with NODE_ENV=test: hub mode applies every check whatever NODE_ENV says, and a
// dev PC's PostgreSQL tools are inside Docker, which production refuses (pg-tools.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectRunner, parseDbUrl, psql, timestampForFile, writeDump } from './lib.mjs';

const baseUrl = process.env.TEST_DATABASE_URL;
const suffix = process.env.TEST_DATABASE_SUFFIX;
const skip = !baseUrl || !suffix ? 'needs TEST_DATABASE_URL and TEST_DATABASE_SUFFIX' : false;
const repo = resolve(import.meta.dirname, '../..');

const urlFor = (db) => {
  const u = new URL(baseUrl);
  u.pathname = `/${db}`;
  return u.toString();
};
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}
/**
 * The SQL of a migration's down(), read from its file: a migration that only replaces
 * functions or checks is undone exactly as it says (one sql`...` with no interpolation).
 */
function downSql(name) {
  const text = readFileSync(join(repo, 'packages/database/migrations', `${name}.ts`), 'utf8');
  const down = text.slice(text.indexOf('export async function down'));
  const start = down.indexOf('sql`') + 4;
  const body = down.slice(start, down.indexOf('`', start));
  assert.ok(start > 3 && body.trim() && !body.includes('${'), `${name}: down() SQL not found`);
  return body;
}
/**
 * Whether the recorded-payment trigger is this release's: it lets the counter take cash for
 * a delivery until its run is out (2026112201, then 2026112302), so it reads the run stops.
 * The old hub's refused any counter cash on a delivery and read none.
 */
const RUN_AWARE =
  "select position('delivery_run_stops' in prosrc) > 0 from pg_proc where proname = 'validate_recorded_tender'";
function migrate(db) {
  const r = spawnSync(
    'pnpm',
    ['--filter', '@cassidys/database', 'exec', 'tsx', 'src/cli.ts', 'migrate'],
    {
      cwd: repo,
      env: { ...process.env, DATABASE_URL: urlFor(db) },
      encoding: 'utf8',
      shell: true,
    },
  );
  assert.equal(r.status, 0, r.stderr);
}
/** Databases whose names start with `prefix` (the swap keeps the replaced one by name). */
async function databasesLike(runner, conn, prefix) {
  return (
    await psql(
      runner,
      conn,
      'postgres',
      `select datname from pg_database where starts_with(datname, '${prefix}') order by 1`,
    )
  )
    .split('\n')
    .filter(Boolean);
}
function restore(args, env) {
  const r = spawnSync(process.execPath, [join(repo, 'scripts/backup/restore.mjs'), ...args], {
    cwd: repo,
    env: { ...process.env, NODE_ENV: 'test', ...env },
    encoding: 'utf8',
    timeout: 240_000,
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test(
  'restores a dump into the hub database, with a safety dump, and refuses when it must',
  { skip, timeout: 600_000 },
  async () => {
    const source = `cassidys_test_restoresrc_${suffix}`;
    const target = `cassidys_test_restorehub_${suffix}`;
    const conn = parseDbUrl(baseUrl);
    const runner = detectRunner();
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-restore-e2e-'));
    const marker = async (db) =>
      psql(runner, { ...conn, database: db }, db, 'select v from restore_e2e_marker');
    try {
      // A small database with the real schema (the after-restore step needs it) and a marker.
      for (const db of [source, target])
        await psql(runner, conn, 'postgres', `drop database if exists "${db}"`);
      await psql(runner, conn, 'postgres', `create database "${source}"`);
      const migrate = spawnSync(
        'pnpm',
        ['--filter', '@cassidys/database', 'exec', 'tsx', 'src/cli.ts', 'migrate'],
        {
          cwd: repo,
          env: { ...process.env, DATABASE_URL: urlFor(source) },
          encoding: 'utf8',
          shell: true,
        },
      );
      assert.equal(migrate.status, 0, migrate.stderr);
      await psql(
        runner,
        { ...conn, database: source },
        source,
        "create table restore_e2e_marker (v text); insert into restore_e2e_marker values ('from-the-backup')",
      );
      const { file: dump } = await writeDump(
        runner,
        { ...conn, database: source },
        join(dir, `${source}_${timestampForFile()}.dump`),
      );

      const port = await freePort();
      const hubEnv = {
        HUB_URL: `http://127.0.0.1:${String(port)}`,
        PORT: String(port),
        HTTPS_PFX_FILE: '',
      };
      const args = ['--hub', '--file', dump, '--url', urlFor(target), '--out', dir];

      // 1. Onto a PC with no database yet (the spare hub): created, nothing to save first.
      const first = restore([...args, '--confirm', target], hubEnv);
      assert.equal(first.status, 0, first.out);
      assert.match(first.out, /REPLACES the database/);
      assert.match(first.out, /does not exist yet/);
      assert.match(first.out, /restore: DONE/);
      // A8-01: migrated before the after-restore step, so the next steps no longer ask for it.
      assert.match(first.out, /already brought up to this release \(pnpm db:migrate ran\)/);
      assert.ok(first.out.indexOf('Database is up to date') < first.out.indexOf('after-restore ('));
      assert.match(first.out, /after-restore \(backup from/);
      assert.equal(await marker(target), 'from-the-backup');
      assert.equal(readdirSync(dir).filter((f) => f.startsWith('pre-restore-')).length, 0);

      // 2. Over a database that exists: it is saved first as pre-restore-<db>_<time>.dump.
      await psql(
        runner,
        { ...conn, database: target },
        target,
        "update restore_e2e_marker set v = 'changed-since'",
      );
      const second = restore([...args, '--confirm', target], hubEnv);
      assert.equal(second.status, 0, second.out);
      assert.match(second.out, /saved the current database first: .*pre-restore-/);
      assert.equal(await marker(target), 'from-the-backup');
      const saved = readdirSync(dir).filter((f) => f.startsWith(`pre-restore-${target}_`));
      assert.equal(saved.filter((f) => f.endsWith('.dump')).length, 1);
      assert.ok(existsSync(join(dir, `${saved.find((f) => f.endsWith('.dump'))}.sha256`)));

      // 3. Refusals change nothing.
      await psql(
        runner,
        { ...conn, database: target },
        target,
        "update restore_e2e_marker set v = 'untouched'",
      );
      const hubUp = createServer();
      await new Promise((done) => hubUp.listen(port, '127.0.0.1', done));
      try {
        const running = restore([...args, '--confirm', target], hubEnv);
        assert.equal(running.status, 1, running.out);
        assert.match(running.out, /the hub is running .*service\.ps1 -Stop/);
      } finally {
        await new Promise((done) => hubUp.close(done));
      }
      const wrong = restore([...args, '--confirm', 'cassidys'], hubEnv);
      assert.equal(wrong.status, 1, wrong.out);
      assert.match(wrong.out, /you typed "cassidys"/);
      const noHub = restore(['--file', dump, '--url', urlFor(target)], {
        ...hubEnv,
        NODE_ENV: 'production',
      });
      assert.equal(noHub.status, 1, noHub.out);
      assert.match(noHub.out, /--hub --file <dump>/);
      assert.equal(await marker(target), 'untouched');
    } finally {
      for (const db of [source, ...(await databasesLike(runner, conn, target))])
        await psql(runner, conn, 'postgres', `drop database if exists "${db}"`).catch(() => {
          // left for the next run, which drops it first
        });
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// A8-01: a backup taken before an upgrade restores onto the upgraded hub (whose schema has
// tables that depend on objects in the dump), and a restore that fails at any point leaves the
// live database exactly as it was.
test(
  'an older backup restores onto a newer schema; a failed restore changes nothing',
  { skip, timeout: 900_000 },
  async () => {
    const old = `cassidys_test_restoreold_${suffix}`;
    const target = `cassidys_test_restorenew_${suffix}`;
    const conn = parseDbUrl(baseUrl);
    const runner = detectRunner();
    const dir = mkdtempSync(join(tmpdir(), 'cassidys-restore-e2e-old-'));
    const on = (db) => ({ ...conn, database: db });
    const q = (db, text) => psql(runner, on(db), db, text);
    const fingerprint = async (db) => ({
      marker: await q(db, 'select v from restore_e2e_marker'),
      tables: await q(
        db,
        "select string_agg(table_name, ',' order by table_name) from information_schema.tables where table_schema='public'",
      ),
      migrations: await q(db, "select string_agg(name, ',' order by name) from kysely_migration"),
    });
    const leftovers = async () =>
      (await databasesLike(runner, conn, target)).filter(
        (d) => d !== target && !d.startsWith(`${target}_before_restore_`),
      );
    try {
      for (const db of [old, ...(await databasesLike(runner, conn, target))])
        await psql(runner, conn, 'postgres', `drop database if exists "${db}"`);
      for (const db of [old, target]) {
        await psql(runner, conn, 'postgres', `create database "${db}"`);
        migrate(db);
      }
      // The "old" hub: every migration from 2026111403 on undone (delivery_plan_stops holds a
      // foreign key on orders(location_id, id), so the newer schema cannot drop that key).
      // Later migrations that only add indexes need no undo here: the row in
      // kysely_migration is what makes the hub run them again, and they are IF NOT EXISTS.
      // A later migration that adds a table or a column must be undone here too, and one
      // that replaces a function or a check: those run their own down() SQL, newest first.
      // ADR-0019's three migrations (2026-11-24). 2026112403 only replaces the close's guard
      // with CREATE OR REPLACE and its guard still takes every older close, so running it again
      // on the restored copy is the same as running it the first time: it is left in place
      // (its down() is built from parts that downSql cannot read). 2026112402's down() puts
      // back the payment checks and functions; then the credit ledger of 2026112401, which has
      // no down() on purpose (credit is never dropped by a rollback), is removed by hand here.
      // RPT-S4's till table and its guard (2026120101): an old hub has neither.
      await q(old, 'drop table business_day_tills');
      await q(old, 'drop function guard_business_day_till()');
      // ADR-0020's ProfitPlus usage table (2026112901): an old hub has none.
      await q(old, 'drop table usage_actuals');
      await q(old, downSql('2026112402_customer_credit_tender'));
      await q(
        old,
        `drop table customer_credit_entries;
         drop function customer_credit_entry_rules(), customer_credit_delete_only_on_erasure();
         update roles set permissions = permissions - 'CUSTOMER_CREDIT'`,
      );
      for (const name of [
        // Q-89's driver cash entry: its down() puts back the checks and functions before it.
        '2026112303_cash_returned_by_driver',
        // Q-88's rule for counter cash: its down() puts back 2026112201's function.
        '2026112302_counter_cash_until_departure',
        // Support S0's tables (re-dated at the merge of 2026-11-23 so it runs after the
        // audit's migrations): an old hub has none of them.
        '2026112301_support_incidents',
        '2026112204_loyalty_reverse_cancelled',
        '2026112203_zero_driver_bank',
        '2026112202_settled_driver_cash_returns',
        '2026112201_counter_cash_off_run',
      ])
        await q(old, downSql(name));
      await q(
        old,
        `drop index if exists outbox_events_dead_idx, outbox_events_order_job_idx, production_tickets_recent_idx;
         drop index if exists print_jobs_sending_idx, print_jobs_sent_idx;
         drop table delivery_plan_events, delivery_plan_holds, delivery_plan_stops, delivery_plans;
         delete from kysely_migration where name >= '2026111403_dispatch_plans';
         create table restore_e2e_marker (v text); insert into restore_e2e_marker values ('from-the-old-backup')`,
      );
      // The old hub's trigger refuses any counter cash on a delivery (before Q-83).
      assert.equal(await q(old, RUN_AWARE), 'f');
      const stamp = timestampForFile();
      const { file: oldDump } = await writeDump(runner, on(old), join(dir, `${old}_${stamp}.dump`));
      await q(
        target,
        "create table restore_e2e_marker (v text); insert into restore_e2e_marker values ('live')",
      );

      const port = await freePort();
      const hubEnv = {
        HUB_URL: `http://127.0.0.1:${String(port)}`,
        PORT: String(port),
        HTTPS_PFX_FILE: '',
      };
      const restoreHub = (dump) =>
        restore(
          ['--hub', '--file', dump, '--url', urlFor(target), '--out', dir, '--confirm', target],
          hubEnv,
        );

      // (a) The older backup replaces the newer database and is brought up to this release.
      const ok = restoreHub(oldDump);
      assert.equal(ok.status, 0, ok.out);
      assert.match(ok.out, /restore: DONE/);
      const restored = await fingerprint(target);
      assert.equal(restored.marker, 'from-the-old-backup');
      const files = readdirSync(join(repo, 'packages/database/migrations'))
        .filter((f) => /\.ts$/.test(f))
        .map((f) => f.replace(/\.ts$/, ''))
        .sort();
      assert.equal(restored.migrations, files.join(','));
      assert.match(restored.tables, /(^|,)delivery_plan_stops(,|$)/);
      // ...and its functions are this release's again.
      assert.equal(await q(target, RUN_AWARE), 't');
      // Migrations ran before the after-restore step.
      // However many this release has added since the backup's schema.
      const applied = ok.out.search(/Applied [1-9]\d* migration\(s\)/);
      assert.ok(applied !== -1, ok.out);
      assert.ok(applied < ok.out.indexOf('after-restore'), ok.out);
      // The database it replaced is kept under another name, next to the safety dump.
      const kept = (await databasesLike(runner, conn, `${target}_before_restore_`))[0];
      assert.ok(kept !== undefined, ok.out);
      assert.equal(await q(kept, 'select v from restore_e2e_marker'), 'live');
      await psql(runner, conn, 'postgres', `drop database "${kept}"`);
      assert.deepEqual(await leftovers(), []);

      // (b) A dump cut short: pg_restore fails part way. The live database is untouched.
      await q(target, "update restore_e2e_marker set v = 'untouched'");
      const before = await fingerprint(target);
      const whole = readFileSync(oldDump);
      const cut = join(dir, `${old}_${timestampForFile(new Date(Date.now() + 1000))}.dump`);
      writeFileSync(cut, whole.subarray(0, Math.floor(whole.length * 0.6)));
      const broken = restoreHub(cut);
      assert.equal(broken.status, 1, broken.out);
      assert.match(broken.out, /pg_restore/);
      assert.match(broken.out, new RegExp(`${target} was not changed`));
      assert.deepEqual(await fingerprint(target), before);
      assert.deepEqual(await leftovers(), []);
      assert.deepEqual(await databasesLike(runner, conn, `${target}_before_restore_`), []);

      // (c) A backup from a newer release than this code (it was rolled back): the migrations
      // refuse, after the restore itself worked. Still nothing changes.
      await q(
        old,
        "insert into kysely_migration (name, timestamp) values ('2099010101_from_a_newer_release', now())",
      );
      const { file: newer } = await writeDump(
        runner,
        on(old),
        join(dir, `${old}_${timestampForFile(new Date(Date.now() + 2000))}.dump`),
      );
      const refused = restoreHub(newer);
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /2099010101_from_a_newer_release/);
      assert.match(refused.out, new RegExp(`${target} was not changed`));
      assert.deepEqual(await fingerprint(target), before);
      assert.deepEqual(await leftovers(), []);
    } finally {
      for (const db of [old, ...(await databasesLike(runner, conn, target))])
        await psql(runner, conn, 'postgres', `drop database if exists "${db}"`).catch(() => {
          // left for the next run, which drops it first
        });
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// A8-06: install.ps1 backs up before a re-install with --if-exists; on a first install the
// database may not exist yet, which is not a failure.
test('backup --if-exists skips a database that does not exist yet', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cassidys-backup-ifexists-'));
  try {
    const missing = `cassidys_test_nosuchdb_${suffix}`;
    const r = spawnSync(
      process.execPath,
      [
        join(repo, 'scripts/backup/backup.mjs'),
        '--url',
        urlFor(missing),
        '--out',
        dir,
        '--label',
        'pre-upgrade',
        '--if-exists',
      ],
      { cwd: repo, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`no database ${missing} yet: nothing to back up`));
    assert.deepEqual(readdirSync(dir), []);
    // Without the flag a missing database is still an error.
    const plain = spawnSync(
      process.execPath,
      [join(repo, 'scripts/backup/backup.mjs'), '--url', urlFor(missing), '--out', dir],
      { cwd: repo, encoding: 'utf8', timeout: 60_000 },
    );
    assert.notEqual(plain.status, 0);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
