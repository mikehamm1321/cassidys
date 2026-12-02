#!/usr/bin/env node
// Inner-loop check for one or more workspaces, compact output:
//   node scripts/dev/check-pkg.mjs pricing app-api            (short names → @cassidys/<name>)
//   node scripts/dev/check-pkg.mjs pricing --no-format --only test
// Runs prettier --write on the package, then typecheck, lint, test; prints ≤ ~25 lines
// per package (counts + first errors as file:line) and writes full logs to logs/.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCheckArgs } from './check-args.mjs';

/** The workspace folders whose packages may be named (pnpm-workspace.yaml). */
export const WORKSPACE_ROOTS = ['apps', 'packages', 'services'];

/** The names of the workspace packages under `base` (apps/*, packages/*, services/*). */
export function knownPackages(base = '.') {
  return WORKSPACE_ROOTS.flatMap((root) => {
    const dir = join(base, root);
    return existsSync(dir)
      ? readdirSync(dir)
          .map((name) => join(dir, name, 'package.json'))
          .filter((file) => existsSync(file))
          .map((file) => JSON.parse(readFileSync(file, 'utf8')).name)
          .filter((name) => typeof name === 'string')
      : [];
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();

function main() {
  let options;
  try {
    options = parseCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error('usage: check-pkg.mjs <pkg...> [--no-format] [--only typecheck|lint|test]');
    process.exit(2);
  }
  const { names, only, noFormat } = options;

  // Refuse unknown names up front (a typo used to run three empty steps and print FAIL).
  const known = knownPackages();
  const unknown = names
    .map((name) => (name.startsWith('@') ? name : `@cassidys/${name}`))
    .filter((pkg) => !known.includes(pkg));
  if (unknown.length > 0) {
    console.error(`unknown package: ${unknown.join(', ')}`);
    const short = known.map((n) => n.replace('@cassidys/', '')).sort();
    console.error(`known: ${short.join(' ')}`);
    process.exit(2);
  }
  mkdirSync('logs', { recursive: true });
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

  function run(cmd, args) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', shell: process.platform === 'win32' });
    return { code: r.status ?? 1, out: strip(`${r.stdout ?? ''}\n${r.stderr ?? ''}`) };
  }

  const dirFor = (pkg) => {
    const r = run('pnpm', [
      '--filter',
      pkg,
      'exec',
      'node',
      '-e',
      'process.stdout.write(process.cwd())',
    ]);
    return r.out.trim().split('\n').pop();
  };

  let failed = 0;
  for (const name of names) {
    const pkg = name.startsWith('@') ? name : `@cassidys/${name}`;
    console.log(`\n== ${pkg}`);
    if (!noFormat) {
      const dir = dirFor(pkg);
      if (dir) run('pnpm', ['exec', 'prettier', '--write', '--log-level', 'warn', dir]);
    }
    for (const step of ['typecheck', 'lint', 'test']) {
      if (only && only !== step) continue;
      const { code, out } = run('pnpm', ['--filter', pkg, '--fail-if-no-match', step]);
      const log = join('logs', `${name.replace('@cassidys/', '')}-${step}.log`);
      writeFileSync(log, out);
      const lines = out.split('\n');
      if (step === 'test') {
        const files = lines.find((l) => /Test Files/.test(l))?.trim() ?? '';
        const tests = lines.find((l) => /^\s*Tests\s/.test(l))?.trim() ?? '';
        const fails = lines
          .filter((l) => /^\s*×|^\s*FAIL\s|AssertionError|Error:/.test(l))
          .slice(0, 12);
        console.log(`${code === 0 ? 'PASS' : 'FAIL'} test   ${files} ${tests}`);
        for (const f of fails) console.log(`     ${f.trim()}`);
      } else if (step === 'typecheck') {
        const errs = lines.filter((l) => /error TS\d+/.test(l)).slice(0, 10);
        console.log(
          `${code === 0 ? 'PASS' : 'FAIL'} typecheck ${errs.length ? `(${errs.length}+ errors)` : ''}`,
        );
        for (const e of errs) console.log(`     ${e.trim()}`);
      } else {
        const errs = lines.filter((l) => /^\s+\d+:\d+\s+error/.test(l)).slice(0, 12);
        const file = lines.find((l) => /\.tsx?$/.test(l.trim()));
        console.log(
          `${code === 0 ? 'PASS' : 'FAIL'} lint   ${errs.length ? `(${errs.length} shown)` : ''}`,
        );
        if (errs.length && file) console.log(`     in ${file.trim()}`);
        for (const e of errs) console.log(`     ${e.trim()}`);
      }
      if (code !== 0) {
        failed++;
        console.log(`     log: ${log}`);
      }
    }
  }
  process.exitCode = failed ? 1 : 0;
}
