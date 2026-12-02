#!/usr/bin/env node
// Secret scan for staged changes (BLUEPRINT M1-T13). No dependencies.
// Scans the staged *content* of added/copied/modified files for key-shaped strings and blocks
// the commit (exit 1) on any finding, or when a .env file other than .env.example is staged.
// A line may opt out with the inline marker `# secret-scan: allow` (fake keys in test fixtures).
// Install: git config core.hooksPath scripts/hooks   (details in scripts/hooks/README.md)
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

const MAX_BYTES = 1024 * 1024;
const ALLOW_MARKER = 'secret-scan: allow';
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|bmp|svgz|pdf|woff2?|ttf|eot|otf|zip|gz|tgz|7z|jar|exe|dll|so|dylib|wasm|mp[34]|wav|ogg|mov|avi|xlsx?|docx?|pptx?)$/i;

/** @type {{name: string, re: RegExp}[]} */
const RULES = [
  { name: 'stripe-key', re: /\b(sk|rk|rkcs|pk)_(live|test)_[0-9a-zA-Z]{10,}/g },
  { name: 'cassidys-integration-key', re: /\bcpk_[A-Za-z0-9_-]{20,}/g },
  { name: 'stripe-webhook-secret', re: /\bwhsec_[0-9a-zA-Z]{10,}/g },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'private-key-block', re: /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/g },
  { name: 'github-token', re: /\bgh[pousr]_[0-9A-Za-z]{30,}/g },
  { name: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{8,}/g },
  // M10-T02: the owner's private alert topic and heartbeat link (monitoring, Q-48).
  { name: 'ntfy-topic', re: /ntfy\.sh\/cassidys-[0-9a-f]{32}/g },
  { name: 'heartbeat-url', re: /\bhc-ping\.com\/[0-9a-fA-F-]{20,}/g },
  {
    name: 'generic-credential',
    re: /(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"][^'"]{8,}['"]/gi,
  },
];

const git = (args, opts = {}) =>
  execFileSync('git', args, { encoding: 'buffer', maxBuffer: 16 * MAX_BYTES, ...opts });

const mask = (s) => s.slice(0, 4) + '*'.repeat(Math.min(Math.max(s.length - 4, 4), 20));

// M10-T02: `--history` scans every line ever added in any commit (a secret removed later is
// still in git); `--all` scans every tracked file instead of only the staged ones.
if (process.argv.includes('--history')) {
  // --text: files git calls binary too; first-parent diffs: lines added while merging.
  const log = git(
    [
      'log',
      '--all',
      '--no-color',
      '-p',
      '--text',
      '--diff-merges=first-parent',
      '--format=commit %H',
      // Only this folder's history: since Dec 2, 2026 the POS is pos/ in mikehamm1321/cassidys,
      // beside other projects. In a repo of its own, '.' is the whole repo, as before.
      '--',
      '.',
    ],
    {
      maxBuffer: 512 * MAX_BYTES,
    },
  )
    .toString('utf8')
    .split('\n');
  const hits = [];
  let commit = '';
  for (const line of log) {
    if (line.startsWith('commit ')) commit = line.slice(7, 15);
    if (!line.startsWith('+') || line.startsWith('+++') || line.includes(ALLOW_MARKER)) continue;
    for (const rule of RULES)
      for (const m of line.matchAll(rule.re)) hits.push(`${commit}: ${rule.name}  ${mask(m[0])}`);
  }
  if (hits.length === 0) {
    console.log('secret-scan: history ok (every added line in every commit)');
    process.exit(0);
  }
  console.error(`secret-scan: ${String(hits.length)} finding(s) in history:`);
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}

let staged;
try {
  staged = git(
    process.argv.includes('--all')
      ? ['ls-files', '-z', '--full-name'] // paths from the repo's top, as `git show :<path>` reads them
      : ['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'],
  )
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
} catch (e) {
  console.error(`secret-scan: cannot list staged files: ${e.message}`);
  process.exit(2);
}
if (staged.length === 0) process.exit(0);

const findings = [];
const allowed = [];
let scanned = 0;

for (const path of staged) {
  const base = basename(path);
  if (/^\.env(\..+)?$/.test(base) && base !== '.env.example') {
    findings.push(`${path}: env-file (only .env.example may be committed)`);
    continue;
  }
  if (BINARY_EXT.test(path)) continue;
  const size = Number(
    git(['cat-file', '-s', `:${path}`])
      .toString()
      .trim(),
  );
  if (!Number.isFinite(size) || size > MAX_BYTES) continue;
  const buf = git(['show', `:${path}`]);
  if (buf.subarray(0, 8000).includes(0)) continue; // NUL byte: binary
  scanned++;

  const lines = buf.toString('utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isAllowed = line.includes(ALLOW_MARKER);
    for (const rule of RULES) {
      for (const m of line.matchAll(rule.re)) {
        const entry = `${path}:${i + 1}: ${rule.name}  ${mask(m[0])}`;
        (isAllowed ? allowed : findings).push(entry);
      }
    }
  }
}

for (const a of allowed) console.log(`secret-scan: allowed by inline marker  ${a}`);
if (findings.length === 0) {
  if (scanned > 0) console.log(`secret-scan: ok (${scanned} file(s) scanned)`);
  process.exit(0);
}

console.error(`\nsecret-scan: COMMIT BLOCKED, ${findings.length} finding(s):\n`);
for (const f of findings) console.error(`  ${f}`);
console.error(
  `\nRemove the secret from the staged content (and rotate it if it was ever real).\n` +
    `A deliberately fake value in a test fixture may opt out with "# ${ALLOW_MARKER}" on the same line.\n` +
    `Do not use --no-verify; see scripts/hooks/README.md.\n`,
);
process.exit(1);
