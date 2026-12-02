import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCheckArgs } from './check-args.mjs';

test('only consumes its value, preserving multiple named packages', () => {
  assert.deepEqual(
    parseCheckArgs(['app-pos', '--only', 'test', '@cassidys/app-api', '--no-format']),
    {
      names: ['app-pos', '@cassidys/app-api'],
      only: 'test',
      noFormat: true,
    },
  );
});
test('defaults to formatting and all three checks', () => {
  assert.deepEqual(parseCheckArgs(['pricing']), {
    names: ['pricing'],
    only: null,
    noFormat: false,
  });
});
test('rejects missing packages, invalid options and unsafe package names before launching commands', () => {
  for (const args of [
    [],
    ['--only', 'test'],
    ['app-pos', '--only'],
    ['app-pos', '--only', 'build'],
    ['app-pos', '--unknown'],
    ['app-pos;echo'],
    ['../outside'],
  ]) {
    assert.throws(() => parseCheckArgs(args));
  }
});
test('knows the packages under apps/, packages/ and services/, and nothing else', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { knownPackages, WORKSPACE_ROOTS } = await import('./check-pkg.mjs');
  assert.deepEqual(WORKSPACE_ROOTS, ['apps', 'packages', 'services']);
  const base = mkdtempSync(join(tmpdir(), 'check-pkg-'));
  try {
    const pkg = (dir, name) => {
      mkdirSync(join(base, dir), { recursive: true });
      writeFileSync(join(base, dir, 'package.json'), JSON.stringify({ name }));
    };
    pkg('apps/api', '@cassidys/app-api');
    pkg('packages/database', '@cassidys/database');
    pkg('services/worker', '@cassidys/service-worker');
    pkg('elsewhere/x', '@cassidys/elsewhere');
    mkdirSync(join(base, 'services', 'empty'), { recursive: true });
    assert.deepEqual(knownPackages(base).sort(), [
      '@cassidys/app-api',
      '@cassidys/database',
      '@cassidys/service-worker',
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  // This repository: the worker service is known (the lead runs `check-pkg service-worker`).
  assert.ok(knownPackages().includes('@cassidys/service-worker'));
});
