#!/usr/bin/env node
// Gate + commit in one step (BLUEPRINT §16.1 steps 5–8):
//   node scripts/ship.mjs --message <file> [--paths <p1> <p2> ...] [--skip-check]
// Runs `pnpm check` and `pnpm format:check`; on green stages the given paths (or
// everything tracked/untracked except logs) and commits with the message file.
// On red prints the first failures and commits nothing. Never pushes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { controlCharProblems } from './dev/text-guard.mjs';
import { hasTestDatabase } from './dev/test-database-guard.mjs';
import { readDotEnv } from './read-dotenv.mjs';

const argv = process.argv.slice(2);
const flag = (name) => argv.indexOf(name);
const msgIdx = flag('--message');
if (msgIdx === -1 || !argv[msgIdx + 1]) {
  console.error('ship: --message <file> is required');
  process.exit(2);
}
const messageFile = argv[msgIdx + 1];
if (!existsSync(messageFile)) {
  console.error(`ship: no such message file ${messageFile}`);
  process.exit(2);
}
const pathsIdx = flag('--paths');
const paths = pathsIdx === -1 ? [] : argv.slice(pathsIdx + 1).filter((a) => !a.startsWith('--'));
const skipCheck = argv.includes('--skip-check');
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32', ...opts });

mkdirSync('logs', { recursive: true });

// Before the long gate: no control characters in the files about to be committed.
const candidates =
  paths.length > 0
    ? paths
    : sh('git', ['status', '--porcelain', '-uall'])
        .stdout.split('\n')
        .filter((l) => l.length > 3)
        .map((l) => l.slice(3).trim());
const hidden = controlCharProblems(candidates);
if (hidden.length > 0) {
  console.log(
    'ship: control characters in files to commit (an escape written as the real character?):',
  );
  for (const p of hidden) console.log(`  ${p}`);
  process.exit(1);
}

if (!skipCheck) {
  // Without a test database about 150 PostgreSQL suites skip themselves and the check still
  // says PASS: money, orders and payments would ship untested (quality review, 2026-11-15).
  if (!hasTestDatabase(process.env, readDotEnv(resolve('.env')))) {
    console.log(
      'ship: TEST_DATABASE_URL is not set (environment or .env), so the database tests would be skipped. Nothing was committed. See docs/runbooks/dev-setup.md.',
    );
    process.exit(1);
  }
  const check = sh('pnpm', ['check']);
  const out = strip(`${check.stdout ?? ''}\n${check.stderr ?? ''}`);
  writeFileSync('logs/ship-check.log', out);
  const tasks = out
    .split('\n')
    .filter((l) => /Tasks:|behaved/.test(l))
    .map((l) => l.trim());
  console.log(`check: ${check.status === 0 ? 'PASS' : 'FAIL'}  ${[...new Set(tasks)].join(' · ')}`);
  if (check.status !== 0) {
    const fails = out
      .split('\n')
      .filter((l) => /error TS|✖|^\s*×|FAIL\s|≠/.test(l))
      .slice(0, 15);
    for (const f of fails) console.log(`  ${f.trim()}`);
    console.log('  full log: logs/ship-check.log');
    process.exit(1);
  }
  const fmt = sh('pnpm', ['format:check']);
  if (fmt.status !== 0) {
    console.log('format:check: FAIL (run pnpm format)');
    process.exit(1);
  }
}

const add = paths.length > 0 ? sh('git', ['add', '--', ...paths]) : sh('git', ['add', '-A']);
if (add.status !== 0) {
  console.error(strip(add.stderr ?? ''));
  process.exit(1);
}
sh('git', ['reset', '-q', '--', '.check.log', '.check.exit', '.lint.log', 'logs']);
const staged = sh('git', ['diff', '--cached', '--name-only']).stdout.trim();
if (staged === '') {
  console.log('ship: nothing staged; no commit made');
  process.exit(1);
}
const message = readFileSync(messageFile, 'utf8');
const commit = sh('git', ['commit', '-q', '-F', messageFile]);
if (commit.status !== 0) {
  console.error(strip(`${commit.stdout ?? ''}\n${commit.stderr ?? ''}`));
  process.exit(1);
}
const hash = sh('git', ['rev-parse', '--short', 'HEAD']).stdout.trim();
console.log(`shipped ${hash}: ${message.split('\n')[0]}`);
console.log(`  files: ${staged.split('\n').length}`);
