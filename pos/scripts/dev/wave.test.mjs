import { test } from 'node:test';
import assert from 'node:assert/strict';
import { databasePattern, skipped, workerId } from './wave.mjs';

test('a worker id is short and plain: it ends up in paths and database names', () => {
  for (const good of ['w1', 'w17', 'r2', 'docs3']) assert.equal(workerId(good), good);
  for (const bad of ['', 'W1', '1w', 'w-1', 'w 1', '../x', 'w1;drop', 'a'.repeat(13), undefined])
    assert.throws(() => workerId(bad), /worker id/);
});

test('only that worker`s throwaway test databases match, never the dev or shared test ones', () => {
  const mine = new RegExp(databasePattern('w7'));
  assert.equal(mine.test('cassidys_test_api_orders_w7'), true);
  assert.equal(mine.test('cassidys_test_database_w7'), true);
  for (const other of [
    'cassidys_dev',
    'cassidys_test',
    'cassidys_test_api_orders',
    'cassidys_test_api_orders_w70',
    'cassidys_test_api_orders_w17',
    'cassidys_test_w7_extra',
    'other_cassidys_test_x_w7',
    'postgres',
  ])
    assert.equal(mine.test(other), false, other);
  assert.throws(() => databasePattern("w7'; drop"), /worker id/);
});

test('drafts and logs of a worker never come into main', () => {
  assert.equal(skipped('.agent-drafts/w7/REPORT.md'), true);
  assert.equal(skipped('logs/app-api-test.log'), true);
  assert.equal(skipped('apps/api/src/routes/x.ts'), false);
  assert.equal(skipped('docs/logs/notes.md'), false);
});
