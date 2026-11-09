#!/usr/bin/env node
// Proves the dependency-boundary lint rules fire (BLUEPRINT §7.1, M1-T05).
// Writes throwaway probe files that violate each rule, runs ESLint on them,
// asserts the expected rule reports, then deletes the probes. Exit 1 on any miss.
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();

/** @type {{file: string, code: string, expect: string | null, why: string}[]} */
const probes = [
  // Pure packages
  {
    file: 'packages/pricing/src/__probe_pg.ts',
    code: "import pg from 'pg';\nexport { pg };\n",
    expect: 'no-restricted-imports',
    why: 'pricing must not import pg',
  },
  {
    file: 'packages/pricing/src/__probe_stripe.ts',
    code: "import Stripe from 'stripe';\nexport { Stripe };\n",
    expect: 'no-restricted-imports',
    why: 'pricing must not import stripe',
  },
  {
    file: 'packages/pricing/src/__probe_fs.ts',
    code: "import { readFileSync } from 'node:fs';\nexport { readFileSync };\n",
    expect: 'no-restricted-imports',
    why: 'pricing must not touch the filesystem',
  },
  {
    file: 'packages/pricing/src/__probe_now.ts',
    code: 'export const t = Date.now();\n',
    expect: 'no-restricted-syntax',
    why: 'pricing must inject a Clock',
  },
  {
    file: 'packages/domain/src/__probe_newdate.ts',
    code: 'export const d = new Date();\n',
    expect: 'no-restricted-syntax',
    why: 'domain must inject a Clock',
  },
  {
    file: 'packages/domain/src/__probe_uuid.ts',
    code: 'export const id = crypto.randomUUID();\n',
    expect: 'no-restricted-syntax',
    why: 'domain must inject an IdGen',
  },
  {
    file: 'packages/printing/src/__probe_net.ts',
    code: "import { createConnection } from 'node:net';\nexport { createConnection };\n",
    expect: 'no-restricted-imports',
    why: 'printing encodes bytes; hardware service sends them',
  },
  {
    file: 'packages/contracts/src/__probe_domain.ts',
    code: "import { PACKAGE_NAME } from '@cassidys/domain';\nexport { PACKAGE_NAME };\n",
    expect: 'no-restricted-imports',
    why: 'contracts depends only on zod',
  },
  {
    file: 'packages/domain/src/__probe_float.ts',
    code: "export const x = parseFloat('1.5');\n",
    expect: 'no-restricted-syntax',
    why: 'no float money anywhere',
  },
  // Browser apps
  {
    file: 'apps/pos/src/__probe_pricing.ts',
    code: "import { PACKAGE_NAME } from '@cassidys/pricing';\nexport { PACKAGE_NAME };\n",
    expect: 'no-restricted-imports',
    why: 'clients never compute totals (ADR-0004)',
  },
  {
    file: 'apps/pos/src/__probe_node.ts',
    code: "import { join } from 'node:path';\nexport { join };\n",
    expect: 'no-restricted-imports',
    why: 'browser code has no Node built-ins',
  },
  {
    file: 'apps/admin/src/__probe_db.ts',
    code: "import { PACKAGE_NAME } from '@cassidys/database';\nexport { PACKAGE_NAME };\n",
    expect: 'no-restricted-imports',
    why: 'browser code never touches the DB',
  },
  // Hub-side
  {
    file: 'apps/api/src/__probe_stripe.ts',
    code: "import Stripe from 'stripe';\nexport { Stripe };\n",
    expect: 'no-restricted-imports',
    why: 'api uses @cassidys/payments, not the SDK',
  },
  {
    file: 'apps/api/src/__probe_sandbox.ts',
    code: "import { presentSandboxTestCard } from '@cassidys/payments/sandbox';\nexport { presentSandboxTestCard };\n",
    expect: 'no-restricted-imports',
    why: 'hub runtime never imports the test-card simulator',
  },
  {
    file: 'services/worker/src/__probe_app.ts',
    code: "import { PACKAGE_NAME } from '@cassidys/app-api';\nexport { PACKAGE_NAME };\n",
    expect: 'no-restricted-imports',
    why: 'nobody imports an app',
  },
  // Allowed (negative probes): expect NO restricted-import error
  {
    file: 'packages/payments/src/__probe_stripe_ok.ts',
    code: "import Stripe from 'stripe';\nexport { Stripe };\n",
    expect: null,
    why: 'payments may import stripe',
  },
  {
    file: 'apps/api/src/__probe_pg_ok.ts',
    code: "import pg from 'pg';\nexport { pg };\n",
    expect: null,
    why: 'api may import pg',
  },
  {
    file: 'services/hardware/src/__probe_net_ok.ts',
    code: "import { createConnection } from 'node:net';\nexport { createConnection };\n",
    expect: null,
    why: 'hardware may open sockets',
  },
  {
    file: 'packages/domain/src/__probe_ok.ts',
    code: 'export const t = 1;\n',
    expect: null,
    why: 'control: clean file lints clean',
  },
];

const written = [];
try {
  for (const p of probes) {
    const abs = join(root, p.file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, p.code);
    written.push(abs);
  }
  let json = '';
  try {
    // Call ESLint's JS entry directly: no shell needed, works the same on Windows and Unix.
    json = execFileSync(
      process.execPath,
      [
        join(root, 'node_modules/eslint/bin/eslint.js'),
        '--format',
        'json',
        '--no-warn-ignored',
        ...probes.map((p) => p.file),
      ],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (e) {
    // eslint exits 1 when there are errors; the JSON is still on stdout.
    json = e.stdout?.toString() ?? '';
    if (!json.trim().startsWith('[')) {
      console.error('eslint did not produce JSON output:\n', e.stderr?.toString() ?? e.message);
      json = '[]';
      process.exitCode = 1;
    }
  }
  const results = JSON.parse(json);
  const byFile = new Map(results.map((r) => [r.filePath.replace(/\\/g, '/'), r]));
  let failures = 0;
  for (const p of probes) {
    const r = byFile.get(join(root, p.file).replace(/\\/g, '/'));
    const ruleIds = new Set((r?.messages ?? []).map((m) => m.ruleId));
    const boundaryHit = ruleIds.has('no-restricted-imports') || ruleIds.has('no-restricted-syntax');
    const ok = p.expect ? ruleIds.has(p.expect) : !boundaryHit;
    if (!ok) failures++;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${p.file.padEnd(48)} ${p.expect ? 'expects ' + p.expect : 'expects clean'}  (${p.why})`,
    );
    if (!ok)
      for (const m of r?.messages ?? [])
        console.log(`        ${m.ruleId ?? 'parse'}: ${m.message}`);
  }
  console.log(
    `\nboundaries: ${probes.length - failures}/${probes.length} probes behaved as expected`,
  );
  process.exitCode = failures ? 1 : 0;
} finally {
  for (const f of written) rmSync(f, { force: true });
}
