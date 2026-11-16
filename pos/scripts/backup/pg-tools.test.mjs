import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exeFromServicePath, findPgTools } from './pg-tools.mjs';

// A fake Windows PC: the folders that hold the three tools, and what each lookup returns.
function windowsPc({
  env = {},
  toolDirs = [],
  services = [],
  programFiles = {},
  docker = false,
} = {}) {
  const files = new Set();
  for (const dir of toolDirs)
    for (const t of ['pg_dump', 'pg_restore', 'psql']) files.add(`${dir}\\${t}.exe`.toLowerCase());
  return {
    env: { ProgramFiles: 'C:\\Program Files', ...env },
    platform: 'win32',
    exists: (p) => files.has(p.toLowerCase()),
    listDir: (p) => programFiles[p] ?? [],
    servicePaths: () => services,
    dockerRunning: () => docker,
  };
}
const PF = 'C:\\Program Files\\PostgreSQL';
const binOf = (v) => `${PF}\\${v}\\bin`;

test('PG_BIN wins over everything else', () => {
  const r = findPgTools(
    windowsPc({
      env: { PG_BIN: 'D:\\pg\\bin', PATH: 'C:\\onpath' },
      toolDirs: ['D:\\pg\\bin', 'C:\\onpath', binOf('17')],
      programFiles: { [PF]: ['17'] },
      docker: true,
    }),
  );
  assert.equal(r.kind, 'native');
  assert.equal(r.source, 'PG_BIN');
  assert.equal(r.tools.pg_dump, 'D:\\pg\\bin\\pg_dump.exe');
});

test('then PATH (Windows spells it Path), before the service and Program Files', () => {
  const r = findPgTools(
    windowsPc({
      env: { Path: 'C:\\Windows;C:\\onpath' },
      toolDirs: ['C:\\onpath', binOf('17')],
      services: [`"${binOf('17')}\\pg_ctl.exe" runservice -N "postgresql-x64-17"`],
      programFiles: { [PF]: ['17'] },
    }),
  );
  assert.equal(r.source, 'PATH');
  assert.equal(r.tools.psql, 'C:\\onpath\\psql.exe');
});

test('a PATH with only some of the tools does not count', () => {
  const pc = windowsPc({ env: { PATH: 'C:\\half' }, toolDirs: [binOf('16')] });
  const exists = pc.exists;
  pc.exists = (p) => p.toLowerCase() === 'c:\\half\\psql.exe' || exists(p);
  pc.listDir = (p) => (p === PF ? ['16'] : []);
  assert.equal(findPgTools(pc).source, 'Program Files');
});

test('then the folder of the PostgreSQL service, even outside Program Files', () => {
  const r = findPgTools(
    windowsPc({
      env: { PATH: 'C:\\Windows' },
      toolDirs: ['E:\\Postgres\\bin', binOf('17')],
      services: ['"E:\\Postgres\\bin\\pg_ctl.exe" runservice -N "postgresql-x64-15" -D "E:\\data"'],
      programFiles: { [PF]: ['17'] },
    }),
  );
  assert.equal(r.source, 'service');
  assert.equal(r.bin, 'E:\\Postgres\\bin');
});

test('then the newest version under Program Files (by number, not by text)', () => {
  const r = findPgTools(
    windowsPc({
      toolDirs: [binOf('9.6'), binOf('16'), binOf('17')],
      programFiles: { [PF]: ['9.6', '17', '16', 'pgAdmin 4', '18'] }, // 18 has no tools
    }),
  );
  assert.equal(r.bin, binOf('17'));
});

test('Docker only off production; otherwise a clear error lists what was tried', () => {
  const dev = findPgTools(windowsPc({ env: { PG_BIN: 'D:\\gone', PATH: 'C:\\x' }, docker: true }));
  assert.equal(dev.kind, 'docker');
  assert.match(dev.warning, /PG_BIN=D:\\gone does not hold/);

  const prod = () =>
    findPgTools(
      windowsPc({
        env: { NODE_ENV: 'production', PG_BIN: 'D:\\gone', PATH: 'C:\\x' },
        services: ['"E:\\broken\\pg_ctl.exe" runservice'],
        docker: true,
      }),
    );
  assert.throws(prod, (e) => {
    for (const part of [
      'PG_BIN=D:\\gone',
      'PATH',
      'service folder E:\\broken',
      `${PF}\\<version>\\bin`,
      'Docker: not used on a production hub',
      'set PG_BIN',
    ])
      assert.ok(e.message.includes(part), `${part} missing from: ${e.message}`);
    return true;
  });
});

test('a wrong PG_BIN falls through to the search, with a warning', () => {
  const r = findPgTools(
    windowsPc({
      env: { PG_BIN: 'D:\\old\\bin' },
      toolDirs: [binOf('17')],
      programFiles: { [PF]: ['17'] },
    }),
  );
  assert.equal(r.bin, binOf('17'));
  assert.match(r.warning, /PG_BIN=D:\\old\\bin does not hold pg_dump, pg_restore and psql/);
});

test('on Linux or macOS: PATH with ":" and no .exe, never the Windows places', () => {
  const files = new Set([
    '/usr/lib/pg/bin/pg_dump',
    '/usr/lib/pg/bin/pg_restore',
    '/usr/lib/pg/bin/psql',
  ]);
  let askedService = false;
  const r = findPgTools({
    env: { PATH: '/bin:/usr/lib/pg/bin' },
    platform: 'linux',
    exists: (p) => files.has(p),
    listDir: () => [],
    servicePaths: () => {
      askedService = true;
      return [];
    },
    dockerRunning: () => false,
  });
  assert.equal(r.tools.pg_restore, '/usr/lib/pg/bin/pg_restore');
  assert.equal(askedService, false);
});

test('reads the program out of a service command line', () => {
  assert.equal(
    exeFromServicePath('"C:\\Program Files\\PostgreSQL\\17\\bin\\pg_ctl.exe" runservice -N "x"'),
    'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_ctl.exe',
  );
  assert.equal(
    exeFromServicePath('C:\\pg\\bin\\pg_ctl.exe runservice -N x'),
    'C:\\pg\\bin\\pg_ctl.exe',
  );
  assert.equal(exeFromServicePath(''), undefined);
  assert.equal(exeFromServicePath(null), undefined);
});
