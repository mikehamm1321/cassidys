import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodePlan, pnpmPlan } from './prereqs.mjs';

test('installs the exact pnpm from packageManager when it is missing or another major', () => {
  assert.deepEqual(pnpmPlan('pnpm@10.34.9', undefined), {
    action: 'install',
    version: '10.34.9',
    command: 'npm install -g pnpm@10.34.9',
    reason: 'pnpm is not installed',
  });
  assert.equal(pnpmPlan('pnpm@10.34.9', '9.15.0').action, 'install');
  assert.match(
    pnpmPlan('pnpm@10.34.9', '9.15.0').reason,
    /pnpm 9\.15\.0 is installed; this release needs 10/,
  );
  assert.equal(pnpmPlan('pnpm@10.34.9', '11.0.0').action, 'install');
  // The same major is fine (pnpm itself switches to the pinned version).
  assert.equal(pnpmPlan('pnpm@10.34.9', '10.2.1').action, 'ok');
  assert.equal(pnpmPlan('pnpm@10.34.9', '10.34.9\r\n').action, 'ok');
  // A hash suffix (pnpm@x.y.z+sha512...) is not part of the version.
  assert.equal(
    pnpmPlan('pnpm@10.34.9+sha512.abc', undefined).command,
    'npm install -g pnpm@10.34.9',
  );
  for (const bad of [undefined, '', 'yarn@4.0.0', 'pnpm@latest', 'pnpm@10'])
    assert.throws(() => pnpmPlan(bad, undefined), /packageManager/);
});

test('the Node.js minimum is the major in .node-version', () => {
  assert.deepEqual(nodePlan('26\n', 'v26.1.0'), { ok: true, want: 26, message: 'Node.js 26.1.0' });
  assert.equal(nodePlan('26', 'v27.0.0').ok, true);
  const old = nodePlan('26', 'v22.9.0');
  assert.equal(old.ok, false);
  assert.match(old.message, /Node\.js 22\.9\.0 is too old: install Node\.js 26 LTS or newer/);
  assert.equal(nodePlan('v26.2', 'v26.0.0').ok, true);
  assert.throws(() => nodePlan('lts/*', 'v26.0.0'), /\.node-version/);
});

test('the repository pins agree with what the installer reads', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pnpmPlan(pkg.packageManager, undefined).action, 'install');
  const nodeVersion = readFileSync(new URL('../../.node-version', import.meta.url), 'utf8');
  assert.equal(nodePlan(nodeVersion, process.version).ok, true);
});
