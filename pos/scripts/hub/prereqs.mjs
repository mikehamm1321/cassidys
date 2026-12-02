#!/usr/bin/env node
// What the hub installer needs before it starts: Node.js at the major in .node-version, and
// the pnpm in package.json's packageManager. Node 26 ships without corepack, so pnpm comes
// from npm, at exactly the pinned version.
//   node scripts/hub/prereqs.mjs pnpm [--installed <version>]   -> one JSON line: pnpmPlan
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** { action: 'ok' | 'install', version, command, reason } for the pinned and installed pnpm. */
export function pnpmPlan(packageManager, installed) {
  const m = /^pnpm@(\d+)\.(\d+)\.(\d+)(?:[+].*)?$/.exec(packageManager ?? '');
  if (m === null)
    throw new Error(
      `package.json packageManager must be pnpm@<major.minor.patch>, got ${String(packageManager)}`,
    );
  const version = `${m[1]}.${m[2]}.${m[3]}`;
  const command = `npm install -g pnpm@${version}`;
  const have = typeof installed === 'string' ? installed.trim() : '';
  if (have === '') return { action: 'install', version, command, reason: 'pnpm is not installed' };
  const haveMajor = /^(\d+)\./.exec(have)?.[1];
  if (haveMajor !== m[1])
    return {
      action: 'install',
      version,
      command,
      reason: `pnpm ${have} is installed; this release needs ${m[1]} (${version})`,
    };
  return { action: 'ok', version, command, reason: `pnpm ${have}` };
}

/** Is the installed Node.js (`process.version` form) at least the major in .node-version? */
export function nodePlan(nodeVersionFile, installed) {
  const m = /^v?(\d+)(\.\d+)*$/.exec(String(nodeVersionFile ?? '').trim());
  if (m === null)
    throw new Error(`.node-version must hold a version number, got ${String(nodeVersionFile)}`);
  const want = Number(m[1]);
  const have = String(installed).trim().replace(/^v/, '');
  const ok = Number(have.split('.')[0]) >= want;
  return {
    ok,
    want,
    message: ok
      ? `Node.js ${have}`
      : `Node.js ${have} is too old: install Node.js ${String(want)} LTS or newer (from nodejs.org; the version in .node-version).`,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [what] = process.argv.slice(2);
  const i = process.argv.indexOf('--installed');
  const installed = i === -1 ? undefined : process.argv[i + 1];
  if (what !== 'pnpm') {
    console.error('prereqs: usage pnpm [--installed <version>]');
    process.exit(2);
  }
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify(pnpmPlan(pkg.packageManager, installed)));
}
