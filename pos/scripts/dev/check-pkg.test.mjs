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
