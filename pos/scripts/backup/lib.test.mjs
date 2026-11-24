// lib.mjs failure paths with fake PostgreSQL tools (small node scripts), no database needed:
// a full disk while dumping (A8-02), pg_restore stopping before it has read its input (A8-05),
// and the scratch-database guard shared by verify and drill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { assertScratchName, run, writeDump } from './lib.mjs';

const repo = resolve(import.meta.dirname, '../..');
const conn = { user: 'u', password: 'p', host: 'localhost', port: '5432', database: 'cassidys' };

function fakeTool(dir, name, body) {
  const file = join(dir, name);
  // No shebang or chmod: Windows cannot spawn a script, so the tool is `node <file>`.
  writeFileSync(file, `${body}\n`);
  return [process.execPath, file];
}
function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cassidys-lib-test-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

// A pg_dump that writes 8 MB, far more than the "disk" below holds. Bounded, so a broken
// writer can never fill the real disk; once nobody reads its output it blocks for ever.
const BIG_DUMP = `
const chunk = Buffer.alloc(64 * 1024, 120);
let left = 128;
const more = () => {
  while (left > 0) { left--; if (!process.stdout.write(chunk)) return process.stdout.once('drain', more); }
};
more();`;

/** A writer onto `path` that fails like a full disk once `limit` bytes are written. */
function diskThatFills(path, limit) {
  let written = 0;
  return () =>
    new Writable({
      write(chunk, _enc, done) {
        if (written + chunk.length > limit) {
          const err = new Error('ENOSPC: no space left on device, write');
          err.code = 'ENOSPC';
          done(err);
          return;
        }
        written += chunk.length;
        appendFileSync(path, chunk);
        done();
      },
    });
}

test('a full disk during pg_dump fails the backup and removes the .partial file', async () => {
  await withDir(async (dir) => {
    const runner = { kind: 'native', tools: { pg_dump: fakeTool(dir, 'pg_dump', BIG_DUMP) } };
    const file = join(dir, 'cassidys_2026-11-19_12-00-00Z.dump');
    const started = Date.now();
    await assert.rejects(
      writeDump(runner, conn, file, { createWriter: diskThatFills(`${file}.partial`, 256 * 1024) }),
      /ENOSPC/,
    );
    // The child was stopped (it would wait for ever) and nothing is left behind.
    assert.ok(Date.now() - started < 20_000);
    assert.deepEqual(readdirSync(dir).sort(), ['pg_dump']);
  });
});

test('a pg_dump that fails removes the .partial file too', async () => {
  await withDir(async (dir) => {
    const runner = {
      kind: 'native',
      tools: {
        pg_dump: fakeTool(
          dir,
          'pg_dump',
          "process.stdout.write('half a dump'); process.stderr.write('pg_dump: error: connection lost'); process.exit(1);",
        ),
      },
    };
    const file = join(dir, 'cassidys_2026-11-19_12-00-00Z.dump');
    await assert.rejects(writeDump(runner, conn, file), /connection lost/);
    assert.deepEqual(readdirSync(dir).sort(), ['pg_dump']);
  });
});

test('pg_restore stopping early reports its own error, not a broken pipe', async () => {
  await withDir(async (dir) => {
    const runner = {
      kind: 'native',
      tools: {
        pg_restore: fakeTool(
          dir,
          'pg_restore',
          "process.stderr.write('pg_restore: error: could not execute query: the real problem'); process.exit(1);",
        ),
      },
    };
    const dump = join(dir, 'big.dump');
    writeFileSync(dump, Buffer.alloc(4 * 1024 * 1024, 1)); // far more than a pipe holds
    for (let i = 0; i < 5; i++)
      await assert.rejects(
        run(runner, 'pg_restore', ['-d', 'x'], conn, { stdinFile: dump }),
        /pg_restore exited 1: pg_restore: error: could not execute query: the real problem/,
      );
  });
});

test('an unreadable input file is an error, not a crash', async () => {
  await withDir(async (dir) => {
    const runner = {
      kind: 'native',
      tools: { pg_restore: fakeTool(dir, 'pg_restore', 'process.stdin.resume();') },
    };
    await assert.rejects(
      run(runner, 'pg_restore', [], conn, { stdinFile: join(dir, 'missing.dump') }),
      /ENOENT/,
    );
  });
});

test('a scratch database is never the live one, postgres or a template', () => {
  for (const bad of ['cassidys', 'postgres', 'template0', 'template1', 'CASSIDYS', ''])
    assert.throws(() => assertScratchName('verify', bad, ['cassidys']), /scratch database/, bad);
  assert.throws(
    () => assertScratchName('verify', 'cassidys_dev', ['cassidys_test', 'cassidys_dev']),
    /cannot be cassidys_dev/,
  );
  assert.doesNotThrow(() => assertScratchName('verify', 'cassidys_restore_check', ['cassidys']));
});

test('verify refuses --scratch <the database it backs up> before doing anything', () => {
  const r = spawnSync(
    process.execPath,
    [
      join(repo, 'scripts/backup/verify.mjs'),
      '--url',
      'postgres://u:p@localhost:1/cassidys_live_w2',
      '--scratch',
      'cassidys_live_w2',
    ],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, DATABASE_URL: '' }, timeout: 30_000 },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /verify: the scratch database cannot be cassidys_live_w2/);
  assert.ok(!existsSync(join(repo, 'backups', 'cassidys_live_w2')));
  // The live database named in DATABASE_URL is protected too, whatever --url says.
  const hubDb = spawnSync(
    process.execPath,
    [
      join(repo, 'scripts/backup/verify.mjs'),
      '--url',
      'postgres://u:p@localhost:1/cassidys_copy_w2',
      '--scratch',
      'cassidys_hub_w2',
    ],
    {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: 'postgres://u:p@localhost:1/cassidys_hub_w2' },
      timeout: 30_000,
    },
  );
  assert.equal(hubDb.status, 1, hubDb.stdout + hubDb.stderr);
  assert.match(hubDb.stderr, /cannot be cassidys_hub_w2/);
});
