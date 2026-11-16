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
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
      assert.match(first.out, /1\. Bring the database up to this release: pnpm db:migrate/);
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
      for (const db of [source, target])
        await psql(runner, conn, 'postgres', `drop database if exists "${db}"`).catch(() => {
          // left for the next run, which drops it first
        });
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
