// .env.example lists every setting the hub reads, so whoever sets up the hub sees them all.
// The API's keys come from its real schema: apps/api/src/config.ts exports only loadConfig, so
// it is called with an environment that records every key the schema asks for. The monitor
// reads process.env directly (no schema), so its keys are read from monitor-main.ts; the same
// for pnpm hub:diagnose (services/worker/src/diagnose/main.ts and plan.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

/** Keys in .env.example, set or commented out (`# KEY=`), as the file shows defaults. */
export function exampleKeys(text) {
  return new Set(
    text
      .split(/\r?\n/)
      .map((l) => /^\s*#?\s*([A-Z][A-Z0-9_]*)=/.exec(l)?.[1])
      .filter(Boolean),
  );
}

/** Keys a source file reads from the environment: `env['KEY']` or `env.KEY`. */
export function envKeysIn(source) {
  return [...source.matchAll(/\benv(?:\['([A-Z][A-Z0-9_]*)'\]|\.([A-Z][A-Z0-9_]*)\b)/g)].map(
    (m) => m[1] ?? m[2],
  );
}

function apiConfigKeys() {
  const probe = `
const { loadConfig } = await import('./src/config.ts');
const seen = new Set();
const note = (k) => { if (typeof k === 'string' && /^[A-Z][A-Z0-9_]*$/.test(k)) seen.add(k); };
const env = new Proxy({}, { get: (_t, k) => { note(k); return undefined; }, has: (_t, k) => { note(k); return false; } });
try { loadConfig(env); } catch { /* defaults only: some keys are required together */ }
console.log(JSON.stringify([...seen].sort()));`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
    cwd: fileURLToPath(new URL('apps/api/', root)),
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
}

test('reads keys from .env.example, commented or not', () => {
  assert.deepEqual(
    [...exampleKeys('A_B=1\n# C=\n  #  D_2=x\n# not a key\nlower=1\n# E =x\r\n')],
    ['A_B', 'C', 'D_2'],
  );
});

test('finds the settings a source file reads from the environment', () => {
  assert.deepEqual(
    envKeysIn(
      "const a = env['HUB_DATA_DIR'];\nprocess.env.NODE_ENV;\nenv['lower']; myenv['X']; env[k];",
    ),
    ['HUB_DATA_DIR', 'NODE_ENV'],
  );
});

test('.env.example has every key the hub API, the monitor, hub:diagnose and the hub scripts read', () => {
  const example = exampleKeys(read('.env.example'));
  const api = apiConfigKeys();
  assert.ok(
    api.length > 40 && api.includes('DATABASE_URL') && api.includes('ORDER_NUMBERING'),
    api.join(' '),
  );
  const monitor = [
    ...read('services/worker/src/monitor-main.ts').matchAll(/env\['([A-Z][A-Z0-9_]*)'\]/g),
  ].map((m) => m[1]);
  assert.ok(
    monitor.includes('MONITOR_NTFY_URL') && monitor.includes('MONITOR_HEARTBEAT_URL'),
    monitor.join(' '),
  );
  // pnpm hub:diagnose reads process.env directly too (main.ts; plan.ts only parses arguments
  // today, and is read so a setting added there is not missed).
  const diagnose = [
    'services/worker/src/diagnose/main.ts',
    'services/worker/src/diagnose/plan.ts',
  ].flatMap((file) => envKeysIn(read(file)));
  assert.ok(
    diagnose.includes('HUB_DATA_DIR') && diagnose.includes('DATABASE_URL'),
    diagnose.join(' '),
  );
  const scripts = ['PG_BIN', 'HUB_STOP_FILE'];
  const missing = [...new Set([...api, ...monitor, ...diagnose, ...scripts])]
    .filter((k) => !example.has(k))
    .sort();
  assert.deepEqual(missing, [], `add these to .env.example: ${missing.join(', ')}`);
});

test('.env.example holds no real secret values', () => {
  for (const line of read('.env.example').split(/\r?\n/)) {
    const m = /^\s*#?\s*([A-Z][A-Z0-9_]*(KEY|SECRET|TOKEN|SID|PASSPHRASE))=(\S*)/.exec(line);
    if (m === null) continue;
    // Empty, or a placeholder ending in "..." (rk_test_..., whsec_...).
    assert.ok(m[3] === '' || m[3].endsWith('...'), line);
  }
});
