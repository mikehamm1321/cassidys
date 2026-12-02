import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCard,
  validateSource,
  buildPacket,
  contextWindow,
  localModel,
  validateReport,
} from './ollama-draft-lib.mjs';

const card = {
  id: 'sample',
  objective: 'Suggest edge cases',
  files: [{ path: 'apps/api/src/orders/repeat.ts', start: 1, end: 80 }],
};
test('reserves context for Unicode input and completion', () => {
  assert.equal(contextWindow('small'), 8192);
  assert.equal(contextWindow('x'.repeat(14000)), 32768);
  assert.equal(contextWindow('😀'.repeat(3000)), 16384);
});
test('requires a bounded task and explicit source ranges', () => {
  assert.deepEqual(validateCard(card), card);
  for (const input of [
    { ...card, id: '../escape' },
    { ...card, files: [] },
    { ...card, files: Array(5).fill(card.files[0]) },
    { ...card, objective: '' },
    { ...card, files: [{ path: 'docs/a.md', start: 0, end: 1 }] },
  ])
    assert.throws(() => validateCard(input));
});
test('refuses traversal, private data, generated folders and non-source input', () => {
  for (const path of [
    '../secret.ts',
    'C:/secret.ts',
    'docs/../.env',
    '.env',
    'logs/a.log',
    'docs/CassidysPOSDebugReview',
    'apps/api/node_modules/a.ts',
    'packages/db/backups/a.json',
    'docs/customers.csv',
  ])
    assert.throws(() => validateSource(path));
  validateSource('docs/specifications/GEOCODING.md');
  validateSource('services/worker/src/monitor/checks.ts');
  validateSource('tests/reliability/test/scenarios.test.ts');
  assert.throws(() => validateSource('services/worker/.env'));
});
test('packet contains only selected numbered lines and refuses silent truncation', () => {
  const narrow = { ...card, files: [{ path: 'apps/api/src/a.ts', start: 2, end: 2 }] };
  const packet = buildPacket(narrow, () => 'excluded\nselected\nexcluded');
  assert.match(packet, /2: selected/);
  assert.doesNotMatch(packet, /excluded/);
  assert.throws(() => buildPacket(card, () => 'short'));
  assert.throws(() => buildPacket(narrow, () => `one\n${'x'.repeat(24001)}`));
});
test('only installed local models and complete bounded reports are accepted', () => {
  assert.equal(localModel({ models: [{ name: 'gpt-oss:20b' }] }, {}, 'gpt-oss:20b'), 'gpt-oss:20b');
  assert.throws(() => localModel({ models: [] }, {}, 'gpt-oss:20b'));
  assert.throws(() =>
    localModel({ models: [{ name: 'gpt-oss:20b' }] }, { remote_host: 'cloud' }, 'gpt-oss:20b'),
  );
  assert.throws(() =>
    validateReport({ done: true, done_reason: 'length', message: { content: 'partial' } }),
  );
  assert.equal(
    validateReport({ done: true, done_reason: 'stop', message: { content: 'Useful draft' } }),
    'Useful draft',
  );
});
