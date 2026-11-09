#!/usr/bin/env node
// Mutation check for one guard: replace an exact snippet, run the named test, restore.
//   node scripts/dev/mutate.mjs <package dir> <file in it> <from> <to> <test file> <-t pattern>
//   node scripts/dev/mutate.mjs apps/pos src/order/cardStatus.ts "s.exception === null" "true" \
//     test/card-payment.test.tsx "not booked"
// Prints KILLED when the test fails with the mutation (the test guards the code) or
// SURVIVED when it still passes. The file is always restored, even on errors.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, file, from, to, testFile, pattern] = process.argv.slice(2);
if (!dir || !file || from === undefined || to === undefined || !testFile || !pattern) {
  console.error('usage: mutate.mjs <package dir> <file> <from> <to> <test file> <-t pattern>');
  process.exit(2);
}
const path = join(dir, file);
const original = readFileSync(path, 'utf8');
if (original.split(from).length !== 2) {
  console.error(`the snippet must occur exactly once in ${path}`);
  process.exit(2);
}
let result;
try {
  writeFileSync(path, original.replace(from, to));
  result = spawnSync('npx', ['vitest', 'run', testFile, '-t', pattern], {
    cwd: dir,
    encoding: 'utf8',
    // A killed mutant can print megabytes of diff; keep the summary line reachable.
    maxBuffer: 256 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
} finally {
  writeFileSync(path, original);
}
const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '');
const summary =
  out
    .split('\n')
    .find((l) => /^\s*Tests\s/.test(l))
    ?.trim() ?? '(no test summary)';
if (/\b0 passed\b|no tests/i.test(summary) && !/failed/.test(summary)) {
  console.log(`NO TESTS RAN: ${summary}`);
  process.exit(2);
}
console.log(`${result.status === 0 ? 'SURVIVED' : 'KILLED'}: ${summary}`);
process.exit(result.status === 0 ? 1 : 0);
