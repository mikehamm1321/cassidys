// The list of script tests in package.json ("test:scripts") is typed by hand. On 2026-11-24 a
// missing space joined two paths into one that does not exist: node skipped it without a
// word, and two test files (21 tests) stopped running in the full check. Nobody saw it until
// the count of tests looked low. This test fails when a listed file does not exist, and when
// a script test on disk is not listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const command = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts[
  'test:scripts'
];
const listed = command.split(/\s+/).filter((word) => !['node', '--test'].includes(word));

function scriptTests(dir) {
  const found = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) found.push(...scriptTests(path));
    else if (entry.name.endsWith('.test.mjs')) found.push(path);
  }
  return found;
}

test('the command is "node --test" followed by test files and nothing else', () => {
  assert.match(command, /^node --test /);
  assert.ok(listed.length > 0);
  for (const word of listed) assert.match(word, /^scripts\/[\w./-]+\.test\.mjs$/, word);
});

test('every listed script test exists (a path that does not exist is skipped silently)', () => {
  assert.deepEqual(
    listed.filter((file) => !existsSync(join(root, file))),
    [],
  );
});

test('no script test is listed twice', () => {
  assert.equal(new Set(listed).size, listed.length);
});

test('every script test on disk is listed, so a new one cannot be left out of the check', () => {
  const onDisk = scriptTests('scripts').sort();
  assert.deepEqual(
    onDisk.filter((file) => !listed.includes(file)),
    [],
  );
});
