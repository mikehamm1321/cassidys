#!/usr/bin/env node
// M10-T05: run the fault-injection suite (tests/reliability/scenarios.json) and report one
// line per scenario. Each scenario's tests run in their own package (vitest, JSON report),
// or with node --test for .mjs files. A named test must have run and passed; "*" means
// every test in that file. Needs TEST_DATABASE_URL for the Postgres scenarios.
//   node scripts/dev/reliability.mjs        (pnpm test:reliability)
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const { scenarios } = JSON.parse(
  readFileSync(join(root, 'tests/reliability/scenarios.json'), 'utf8'),
);
if (!process.env.TEST_DATABASE_URL)
  console.warn('reliability: TEST_DATABASE_URL is not set; Postgres scenarios will be skipped');

/** The nearest folder with a package.json above a test file. */
function packageOf(file) {
  let dir = dirname(resolve(root, file));
  while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  return dir;
}

// file (repo-relative) -> { title -> status }, filled per package run.
const results = new Map();
const out = mkdtempSync(join(tmpdir(), 'cassidys-reliability-'));
const files = [...new Set(scenarios.flatMap((s) => s.tests.map((t) => t.file)))];
const byPackage = new Map();
for (const f of files) {
  const pkg = packageOf(f);
  byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), f]);
}

for (const [pkg, list] of byPackage) {
  const vitestFiles = list.filter((f) => !f.endsWith('.mjs'));
  const nodeFiles = list.filter((f) => f.endsWith('.mjs'));
  if (vitestFiles.length > 0) {
    const report = join(
      out,
      `${String(results.size)}-${relative(root, pkg).replace(/[\\/]/g, '_')}.json`,
    );
    spawnSync(
      'npx',
      [
        'vitest',
        'run',
        ...vitestFiles.map((f) => relative(pkg, resolve(root, f)).replace(/\\/g, '/')),
        '--reporter=json',
        `--outputFile=${report}`,
      ],
      { cwd: pkg, shell: true, stdio: 'ignore', env: process.env },
    );
    const json = existsSync(report)
      ? JSON.parse(readFileSync(report, 'utf8'))
      : { testResults: [] };
    for (const file of json.testResults) {
      const rel = relative(root, file.name).replace(/\\/g, '/');
      const titles = {};
      for (const a of file.assertionResults) titles[a.title] = a.status;
      results.set(rel, titles);
    }
  }
  for (const f of nodeFiles) {
    const run = spawnSync('node', ['--test', resolve(root, f)], { cwd: root, encoding: 'utf8' });
    results.set(f, { '*': run.status === 0 ? 'passed' : 'failed' });
  }
}
rmSync(out, { recursive: true, force: true });

let failed = 0;
for (const s of scenarios) {
  if (s.tests.length === 0) {
    console.log(`${s.id} ${s.status.toUpperCase().padEnd(7)} ${s.scenario} (${s.gate})`);
    continue;
  }
  const problems = [];
  for (const t of s.tests) {
    const titles = results.get(t.file);
    if (titles === undefined) {
      problems.push(`${t.file}: no results`);
      continue;
    }
    const statuses = t.name === '*' ? Object.values(titles) : [titles[t.name] ?? 'not run'];
    if (statuses.length === 0 || statuses.some((st) => st !== 'passed'))
      problems.push(
        `${t.file}${t.name === '*' ? '' : ` "${t.name}"`}: ${statuses.length === 0 ? 'nothing ran' : [...new Set(statuses.map(String))].join('/')}`,
      );
  }
  if (problems.length > 0) failed += 1;
  const label = problems.length > 0 ? 'FAIL' : s.status === 'partial' ? 'PARTIAL' : 'PASS';
  console.log(
    `${s.id} ${label.padEnd(7)} ${s.scenario}${problems.length ? `\n      ${problems.join('\n      ')}` : ''}`,
  );
}
console.log(
  failed === 0
    ? 'reliability: all automated scenarios pass'
    : `reliability: ${String(failed)} scenario(s) failing`,
);
process.exitCode = failed === 0 ? 0 : 1;
