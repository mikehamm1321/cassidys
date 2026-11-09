#!/usr/bin/env node
// Mutation check for one guard: replace an exact snippet, run the named test, restore.
//   node scripts/dev/mutate.mjs <package dir> <file in it> <from> <to> <test file> <-t pattern>
//   node scripts/dev/mutate.mjs apps/pos src/order/cardStatus.ts "s.exception === null" "true" \
//     test/card-payment.test.tsx "not booked"
// Prints KILLED when the named tests ran and failed with the mutation (the test guards the
// code) or SURVIVED when they still pass. A run without a test summary (a bad pattern, a
// crash) is an ERROR, never a kill. The file is always restored, even on errors.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

// Batch: node scripts/dev/mutate.mjs --batch list.json, where the list holds
// { label?, dir, file, from, to, test, pattern } entries; one line per mutation. Snippets
// live in JSON, so "||", quotes and backticks never pass through a shell.
if (process.argv[2] === '--batch') {
  const list = JSON.parse(readFileSync(process.argv[3] ?? '', 'utf8'));
  let failed = 0;
  // A missing field would reach the single run as the text "undefined" (a pattern that
  // matches nothing, so every test is skipped): refuse the whole batch up front.
  const missing = list.flatMap((m, i) =>
    ['dir', 'file', 'from', 'to', 'test', 'pattern']
      .filter((k) => typeof m[k] !== 'string' || (k !== 'to' && m[k] === ''))
      .map((k) => `entry ${String(i + 1)} (${m.label ?? '?'}): ${k}`),
  );
  if (missing.length > 0) {
    console.error(`mutate --batch: missing fields\n${missing.join('\n')}`);
    process.exit(2);
  }
  for (const m of list) {
    const r = spawnSync(
      process.execPath,
      [process.argv[1], m.dir, m.file, m.from, m.to, m.test, m.pattern],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (r.status !== 0) failed++;
    const last = `${r.stdout}${r.stderr}`.trim().split('\n').at(-1);
    console.log(`${m.label ?? m.from.trim().slice(0, 50)} => ${last}`);
  }
  console.log(`${String(list.length - failed)} of ${String(list.length)} killed`);
  process.exit(failed === 0 ? 0 : 1);
}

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
// Run vitest's own entry with node, without a shell: a pattern with spaces stays one
// argument (through a Windows shell it split into file filters and failed every run).
const vitest = join(
  dirname(createRequire(resolve(dir, 'package.json')).resolve('vitest/package.json')),
  'vitest.mjs',
);
let result;
try {
  // split/join, not replace: a "$" in the replacement must stay literal.
  writeFileSync(path, original.split(from).join(to));
  result = spawnSync(process.execPath, [vitest, 'run', testFile, '-t', pattern], {
    cwd: dir,
    encoding: 'utf8',
    // A killed mutant can print megabytes of diff; keep the summary line reachable.
    maxBuffer: 256 * 1024 * 1024,
  });
} finally {
  writeFileSync(path, original);
}
const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.replace(/\x1b\[[0-9;]*m/g, '');
const summary = out
  .split('\n')
  .find((l) => /^\s*Tests\s/.test(l))
  ?.trim();
if (summary === undefined) {
  const tail = out.trim().split('\n').slice(-5).join('\n');
  console.log(`ERROR: no test summary (bad pattern or crash), not a kill\n${tail}`);
  process.exit(2);
}
// "4 skipped (4)" or "0 passed": the pattern matched nothing, so nothing was checked.
if (!/[1-9]\d* (passed|failed)\b/.test(summary)) {
  console.log(`NO TESTS RAN: ${summary}`);
  process.exit(2);
}
console.log(`${result.status === 0 ? 'SURVIVED' : 'KILLED'}: ${summary}`);
process.exit(result.status === 0 ? 1 : 0);
