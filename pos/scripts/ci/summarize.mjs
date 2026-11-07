#!/usr/bin/env node
// Run a command, keep its full output in logs/<name>-<timestamp>.log, print a short summary.
// Usage: node scripts/ci/summarize.mjs pnpm test
// Prints PASS/FAIL, exit code, counts it recognizes (vitest, turbo, eslint, tsc), the first
// error lines as file:line: message, and the log path. Exits with the command's exit code.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (argv.length === 0) {
  console.error('usage: summarize.mjs <command> [args...]');
  process.exit(2);
}

const root = process.cwd();
const name =
  argv
    .slice(0, 2)
    .join('-')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'cmd';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
const logDir = join(root, 'logs');
const logPath = join(logDir, `${name}-${stamp}.log`);
mkdirSync(logDir, { recursive: true });

// Windows needs cmd.exe to run .cmd shims such as pnpm, so build one quoted command line there;
// Unix spawns the executable directly with the argument array.
const win = process.platform === 'win32';
const quote = (a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const [cmd, ...args] = argv;
const opts = {
  cwd: root,
  env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  stdio: ['inherit', 'pipe', 'pipe'],
};
const child = win
  ? spawn(argv.map(quote).join(' '), { ...opts, shell: true })
  : spawn(cmd, args, opts);

const chunks = [];
child.stdout.on('data', (c) => chunks.push(c));
child.stderr.on('data', (c) => chunks.push(c));
child.on('error', (e) => {
  console.error(`FAIL  could not start "${argv.join(' ')}": ${e.message}`);
  process.exit(127);
});

child.on('close', (code, signal) => {
  const exitCode = code ?? 1;
  const raw = Buffer.concat(chunks).toString('utf8');
  writeFileSync(
    logPath,
    `$ ${argv.join(' ')}\n\n${raw}\n[exit ${exitCode}${signal ? ' ' + signal : ''}]\n`,
  );
  // Strip ANSI codes and turbo's "pkg:task: " prefixes before matching.
  const lines = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[@\w./-]+:[\w:-]+:\s/, ''));

  const counts = [];
  const seen = new Set();
  const addCount = (label, re) => {
    for (const l of lines) {
      const m = l.match(re);
      if (m && !seen.has(label)) {
        seen.add(label);
        counts.push(`${label}: ${m[1].replace(/\s+/g, ' ').trim()}`);
      }
    }
  };
  addCount('vitest files', /^\s*Test Files\s+(.+)$/);
  addCount('vitest tests', /^\s*Tests\s+(\d.+)$/);
  addCount('turbo', /^\s*Tasks:\s+(.+)$/);
  addCount('eslint', /(\d+ problems? \([^)]*\))/);
  const tsErrors = lines.filter((l) => /\berror TS\d+:/.test(l)).length;
  if (tsErrors) counts.push(`tsc: ${tsErrors} error(s)`);

  const errors = [];
  let eslintFile = null;
  for (const l of lines) {
    if (errors.length >= 10) break;
    let m;
    if ((m = l.match(/^(.+?)\((\d+),\d+\): error TS\d+: (.+)$/))) {
      errors.push(`${m[1]}:${m[2]}: ${m[3]}`);
    } else if ((m = l.match(/^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)\s*>?\s*(.*)$/))) {
      errors.push(`${m[1]}: ${m[2] || 'failed'}`);
    } else if ((m = l.match(/^\s*(?:❯|->)\s+(\S+\.[cm]?[jt]sx?):(\d+):\d+\s*$/))) {
      errors.push(`${m[1]}:${m[2]}: see log`);
    } else if (/^\S+\.[cm]?[jt]sx?$/.test(l.trim()) && !l.startsWith(' ')) {
      eslintFile = l.trim(); // eslint stylish: path line, then "  line:col  error  msg  rule"
    } else if (eslintFile && (m = l.match(/^\s+(\d+):\d+\s+error\s+(.+?)\s{2,}\S+$/))) {
      errors.push(`${eslintFile}:${m[1]}: ${m[2]}`);
    } else if (/\b(Error|error|FAILED|failed)\b/.test(l) && !/^\s*(Tests|Test Files)\s/.test(l)) {
      errors.push(l.trim().slice(0, 160));
    }
  }

  console.log(`${exitCode === 0 ? 'PASS' : 'FAIL'}  ${argv.join(' ')}  (exit ${exitCode})`);
  for (const c of counts) console.log(`  ${c}`);
  if (exitCode !== 0 && errors.length) {
    console.log('  first errors:');
    for (const e of errors) console.log(`    ${e}`);
  }
  console.log(`  log: ${logPath}`);
  process.exit(exitCode);
});
