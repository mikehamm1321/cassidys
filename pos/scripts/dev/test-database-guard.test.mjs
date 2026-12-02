import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasTestDatabase } from './test-database-guard.mjs';

const url = 'postgres://user:pw@localhost:5432/some_test';

test('a test database in the environment or in .env counts', () => {
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: url }, {}), true);
  assert.equal(hasTestDatabase({}, { TEST_DATABASE_URL: url }), true);
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: 'postgresql://h/db' }, {}), true);
});

test('none, empty or not a PostgreSQL address means the database tests would skip', () => {
  assert.equal(hasTestDatabase({}, {}), false);
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: '' }, {}), false);
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: '   ' }, {}), false);
  assert.equal(hasTestDatabase({}, { TEST_DATABASE_URL: 'sqlite://x' }), false);
  assert.equal(hasTestDatabase({ DATABASE_URL: url }, { DATABASE_URL: url }), false);
});

test('the environment wins over .env, as the test configs do', () => {
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: '' }, { TEST_DATABASE_URL: url }), false);
  assert.equal(hasTestDatabase({ TEST_DATABASE_URL: url }, { TEST_DATABASE_URL: '' }), true);
});
