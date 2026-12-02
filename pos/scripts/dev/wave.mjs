#!/usr/bin/env node
// One command per step of a parallel wave (DELEGATION_PLAYBOOK §6d, §6e), so the lead spends
// one short tool call instead of a dozen:
//   node scripts/dev/wave.mjs new w17 w18        worktrees from HEAD, dependencies installed
//   node scripts/dev/wave.mjs take w17           bring a worker's uncommitted result into main
//   node scripts/dev/wave.mjs clean w17 w18      remove worktrees and their test databases
// Prints a short summary. Never commits, never pushes.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TREES = resolve(ROOT, '..', 'cassidys-wt');
const CONTAINER = 'cassidys-postgres';

/** Worker ids are short and plain: they end up in paths and database names. */
export function workerId(value) {
  if (!/^[a-z][a-z0-9]{0,11}$/.test(value ?? ''))
    throw new Error(`worker id "${String(value)}" must be a letter then letters or digits`);
  return value;
}
/** The test databases one worker made: every suite name with that worker's suffix. */
export const databasePattern = (id) => `^cassidys_test_.*_${workerId(id)}$`;
/** Files of a worker that never come into main. */
export const skipped = (path) => path.startsWith('.agent-drafts/') || path.startsWith('logs/');

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}
const git = (args, cwd = ROOT) => run('git', args, { cwd });

function create(ids) {
  mkdirSync(TREES, { recursive: true });
  for (const id of ids.map(workerId)) {
    const tree = join(TREES, id);
    if (existsSync(tree)) {
      console.log(`${id}: already there (${tree})`);
      continue;
    }
    const added = git(['worktree', 'add', '--detach', tree, 'HEAD']);
    if (!added.ok) throw new Error(`${id}: ${added.out.split('\n').at(-1)}`);
    const install = run('pnpm', ['install', '--offline', '--frozen-lockfile'], {
      cwd: tree,
      shell: process.platform === 'win32',
    });
    console.log(`${id}: ${install.ok ? 'ready' : 'INSTALL FAILED'} at ${tree}`);
  }
}

function take(id) {
  const tree = join(TREES, workerId(id));
  if (!existsSync(tree)) throw new Error(`no worktree ${tree}`);
  const dirty = git(['status', '--porcelain', '--untracked-files=no']).out;
  if (dirty !== '')
    throw new Error(
      'main has uncommitted changes: commit them first (a three-way apply needs a clean index)',
    );
  const patch = git(['diff', '--binary'], tree);
  let conflicts = [];
  if (patch.out !== '') {
    const file = join(tree, '.agent-drafts', `${id}.patch`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${patch.out}\n`);
    const applied = git(['apply', '--3way', '--whitespace=nowarn', file]);
    conflicts = applied.out
      .split('\n')
      .filter((line) => /with conflicts|^error:/.test(line))
      .map((line) => line.trim());
    git(['reset', '-q']);
  }
  const fresh = git(['ls-files', '-o', '--exclude-standard'], tree)
    .out.split('\n')
    .filter((path) => path !== '' && !skipped(path));
  for (const path of fresh) {
    mkdirSync(dirname(join(ROOT, path)), { recursive: true });
    copyFileSync(join(tree, path), join(ROOT, path));
  }
  const changed = git(['diff', '--stat'], tree).out.split('\n').at(-1) ?? 'no tracked changes';
  console.log(`${id}: ${changed.trim()} · ${String(fresh.length)} new files`);
  if (conflicts.length > 0) {
    console.log(
      `CONFLICTS (${String(conflicts.length)}): resolve by hand, markers are in the files`,
    );
    for (const line of conflicts.slice(0, 12)) console.log(`  ${line}`);
    process.exitCode = 1;
  }
}

function clean(ids) {
  for (const id of ids.map(workerId)) {
    const tree = join(TREES, id);
    const removed = existsSync(tree) ? git(['worktree', 'remove', '--force', tree]).ok : true;
    // Throwaway test databases only: the name must end in this worker's suffix.
    const sql = `select datname from pg_database where datname ~ '${databasePattern(id)}'`;
    const names = run('docker', [
      'exec',
      CONTAINER,
      'psql',
      '-U',
      'cassidys',
      '-d',
      'postgres',
      '-Atc',
      sql,
    ]);
    let dropped = 0;
    for (const name of names.ok ? names.out.split('\n').filter((n) => n !== '') : []) {
      if (!new RegExp(databasePattern(id)).test(name)) continue;
      const drop = run('docker', [
        'exec',
        CONTAINER,
        'psql',
        '-U',
        'cassidys',
        '-d',
        'postgres',
        '-qc',
        `drop database if exists "${name}"`,
      ]);
      if (drop.ok) dropped += 1;
    }
    console.log(
      `${id}: worktree ${removed ? 'removed' : 'NOT removed'} · ${String(dropped)} test databases dropped`,
    );
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...ids] = process.argv.slice(2);
  try {
    if (command === 'new' && ids.length > 0) create(ids);
    else if (command === 'take' && ids.length === 1) take(ids[0]);
    else if (command === 'clean' && ids.length > 0) clean(ids);
    else {
      console.error('usage: wave.mjs new <id...> | take <id> | clean <id...>');
      process.exit(2);
    }
  } catch (error) {
    console.error(`wave: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
