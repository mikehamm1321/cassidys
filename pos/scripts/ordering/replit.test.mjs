// Tests for scripts/ordering/replit.sh with stub `node` and `pnpm` programs: no installs, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'replit.sh');
const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function stub(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** A PATH holding only stubs (plus the system's sh tools): node reports `nodeVersion`. */
function fakeBin({ nodeVersion = '22.12.0', pnpmVersion } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'replit-sh-'));
  dirs.push(dir);
  stub(
    dir,
    'node',
    `case "$2" in *major*|*split*) echo "${nodeVersion.split('.')[0]}";; *) echo "${nodeVersion}";; esac`,
  );
  if (pnpmVersion !== undefined) stub(dir, 'pnpm', `echo "${pnpmVersion}"`);
  stub(dir, 'npx', 'echo "npx should not run"');
  return dir;
}

function run(command, bin, extraEnv = {}) {
  return spawnSync('/bin/sh', [script, command], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      REPLIT_SH_DRY_RUN: '1',
      SECRET_PROBE: 'do-not-print-me',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

// replit.sh runs on Replit (Linux) only, and these tests drive it with /bin/sh and a POSIX PATH, which Windows lacks.
const posix = process.platform !== 'win32';

describe(
  'scripts/ordering/replit.sh',
  { skip: !posix && 'POSIX shell script for Replit; not run on Windows' },
  () => {
    it('refuses Node 20 and Node 22.11 with one clear line and a non-zero exit', () => {
      for (const v of ['20.11.0', '22.11.0', '22.1.0']) {
        const r = run('start', fakeBin({ nodeVersion: v }));
        assert.notEqual(r.status, 0);
        assert.equal(
          r.stderr.trim(),
          `Online ordering needs Node.js 22.12 or newer; this Repl has v${v}. Choose Node.js 22.12+ in the Repl's Dependencies/System settings.`,
        );
        assert.equal(r.stdout, '');
      }
    });

    it('accepts Node 22.12, 22.23 and 26', () => {
      for (const v of ['22.12.0', '22.23.5', '26.13.1']) {
        const r = run('start', fakeBin({ nodeVersion: v }));
        assert.equal(r.status, 0, `${v}: ${r.stderr}`);
      }
    });

    it('uses the pnpm on PATH when it is 10.34.9', () => {
      const r = run('build', fakeBin({ pnpmVersion: '10.34.9' }));
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^RUN pnpm install --frozen-lockfile --filter @cassidys\/app-cloud-api\.\.\. --filter @cassidys\/app-ordering\.\.\.$/m,
      );
      assert.match(r.stdout, /^RUN pnpm --filter @cassidys\/app-ordering build$/m);
      assert.match(r.stdout, /npm_config_engine_strict=false npm_config_production=false /);
    });

    it('falls back to npx pnpm@10.34.9 when pnpm is another version or missing', () => {
      for (const pnpmVersion of ['9.1.0', undefined]) {
        const r = run('build', fakeBin({ pnpmVersion }));
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^RUN npx --yes pnpm@10\.34\.9 install --frozen-lockfile /m);
      }
    });

    it('start passes HOST, PORT and the engine override, and runs the service in one node process (not pnpm)', () => {
      const r = run('start', fakeBin({ pnpmVersion: '10.34.9' }));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^RUN node --import tsx src\/main\.ts$/m);
      assert.match(
        r.stdout,
        /^ENV npm_config_engine_strict=false npm_config_production= HOST=0\.0\.0\.0 PORT=4100$/m,
      );
    });

    it('does no database work and prints no environment values', () => {
      const b = run('build', fakeBin({ pnpmVersion: '10.34.9' }));
      assert.doesNotMatch(b.stdout, /migrat|db:|drizzle|psql/i);
      for (const r of [b, run('start', fakeBin({ pnpmVersion: '10.34.9' }))])
        assert.doesNotMatch(r.stdout + r.stderr, /do-not-print-me/);
    });

    it('an unknown command fails with usage', () => {
      const r = run('nope', fakeBin());
      assert.equal(r.status, 2);
      assert.match(r.stderr, /Usage:/);
    });
  },
);
