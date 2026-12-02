// @ts-check
/**
 * Dependency boundaries for Cassidy's POS (BLUEPRINT §7.1, ADR-0004, ADR-0003).
 *
 * The rules, in words:
 *  - packages/domain, pricing, printing and contracts are PURE: no network, DB,
 *    filesystem, clock or randomness. Time and IDs are injected (Clock, IdGen).
 *  - Only packages/payments may import the Stripe SDK.
 *  - Only apps/api, services/* and packages/database may import pg/kysely.
 *  - Only services/hardware (and test fakes) may open raw sockets (net).
 *  - Browser apps never import Node built-ins, the DB, payments, services, or
 *    the pricing engine (clients display totals; they never compute them).
 *  - packages never import apps; nobody imports another app.
 *
 * `scripts/check-boundaries.mjs` writes probe files that violate each rule and
 * asserts ESLint rejects them. Run it with `pnpm check:boundaries`.
 */

/** Node built-ins that do IO. Both bare and `node:` forms are listed. */
const NODE_IO = [
  'fs',
  'fs/promises',
  'net',
  'tls',
  'http',
  'https',
  'http2',
  'dgram',
  'dns',
  'child_process',
  'cluster',
  'worker_threads',
  'os',
  'process',
  'readline',
  'repl',
  'v8',
  'vm',
].flatMap((m) => [m, `node:${m}`]);

/** Everything under node:, for browser code. */
const NODE_ALL_PATTERN = { group: ['node:*'], message: 'Browser code cannot use Node built-ins.' };

const DB_MODULES = [
  'pg',
  'pg-pool',
  'pg-cursor',
  'pg-protocol',
  'postgres',
  'kysely',
  'pg-boss',
  'graphile-worker',
];
const STRIPE_MODULES = [
  'stripe',
  '@stripe/stripe-js',
  '@stripe/terminal-js',
  '@stripe/react-stripe-js',
];
const NET_MODULES = ['net', 'node:net', 'tls', 'node:tls', 'dgram', 'node:dgram'];

const MSG = {
  pure: 'This package is pure (BLUEPRINT §7.1): no IO, no DB, no network. Inject it from the caller.',
  stripe: 'Only packages/payments may import the Stripe SDK (ADR-0003).',
  db: 'Only apps/api, services/* and packages/database may touch PostgreSQL (BLUEPRINT §7.1).',
  net: 'Only services/hardware (and test fakes in packages/testing) may open raw sockets.',
  sandbox:
    'The Stripe test-card simulator is for sandbox scripts and tests only, never hub runtime (pci-terminal-isolation).',
  apps: 'Nobody imports an app; apps are leaves (BLUEPRINT §7.1).',
  services: 'Packages and apps do not import services; services are leaves run by the hub.',
  pricingInClient:
    'Clients never compute authoritative totals. Call POST /v1/orders/quote (ADR-0004).',
  testingInProd: 'Production code must not depend on test fakes.',
};

/** Money-safety syntax rules that apply everywhere (kept here so per-area overrides can re-include them). */
const MONEY_SYNTAX = [
  {
    selector: "CallExpression[callee.object.name='Number'][callee.property.name='parseFloat']",
    message: 'No floating-point money. Use integer cents and packages/domain money utils.',
  },
  {
    selector: "CallExpression[callee.name='parseFloat']",
    message: 'No floating-point money. Use integer cents and packages/domain money utils.',
  },
];

/** Pure packages must not read the clock or randomness directly. */
const PURITY_SYNTAX = [
  {
    selector: "MemberExpression[object.name='Date'][property.name='now']",
    message: 'Pure package: inject a Clock instead of calling Date.now() (BLUEPRINT §7.1).',
  },
  {
    selector: "NewExpression[callee.name='Date'][arguments.length=0]",
    message: 'Pure package: inject a Clock instead of `new Date()` (BLUEPRINT §7.1).',
  },
  {
    selector: "MemberExpression[object.name='Math'][property.name='random']",
    message: 'Pure package: inject an IdGen or random source instead of Math.random().',
  },
  {
    selector: "CallExpression[callee.property.name='randomUUID']",
    message:
      'Pure package: inject an IdGen instead of crypto.randomUUID() (BLUEPRINT §8.2: UUIDv7).',
  },
  {
    selector: "CallExpression[callee.property.name='getRandomValues']",
    message: 'Pure package: inject a random source instead of crypto.getRandomValues().',
  },
  {
    selector: "MemberExpression[object.name='performance'][property.name='now']",
    message: 'Pure package: inject a Clock instead of performance.now().',
  },
];

/**
 * @param {string[]} files
 * @param {{ paths?: {name: string, message: string}[], patterns?: {group: string[], message: string}[], syntax?: unknown[] }} opts
 */
function area(files, opts) {
  /** @type {Record<string, unknown>} */
  const rules = {
    'no-restricted-imports': ['error', { paths: opts.paths ?? [], patterns: opts.patterns ?? [] }],
  };
  if (opts.syntax) rules['no-restricted-syntax'] = ['error', ...opts.syntax];
  return { files, rules };
}

const paths = (/** @type {string[]} */ mods, /** @type {string} */ message) =>
  mods.map((name) => ({ name, message }));

const APPS_PATTERN = { group: ['@cassidys/app-*'], message: MSG.apps };
const SERVICES_PATTERN = { group: ['@cassidys/service-*'], message: MSG.services };
const TESTING_PATTERN = { group: ['@cassidys/testing'], message: MSG.testingInProd };

const PURE_SRC = [
  'packages/domain/src/**/*.ts',
  'packages/pricing/src/**/*.ts',
  'packages/printing/src/**/*.ts',
  'packages/contracts/src/**/*.ts',
];

const BROWSER_SRC = [
  'apps/pos/src/**/*.{ts,tsx}',
  'apps/kds/src/**/*.{ts,tsx}',
  'apps/admin/src/**/*.{ts,tsx}',
  'apps/ordering/src/**/*.{ts,tsx}',
  'apps/driver/src/**/*.{ts,tsx}',
  'packages/ui/src/**/*.{ts,tsx}',
];

/** @type {import('eslint').Linter.Config[]} */
export const boundaries = [
  // Default for every TS file: no Stripe, no DB, no raw sockets, no apps.
  area(['**/*.{ts,tsx}'], {
    paths: [
      ...paths(STRIPE_MODULES, MSG.stripe),
      ...paths(DB_MODULES, MSG.db),
      ...paths(NET_MODULES, MSG.net),
    ],
    patterns: [APPS_PATTERN],
  }),

  // Pure packages (production source only; their tests may use node:fs for fixtures).
  area(PURE_SRC, {
    paths: [
      ...paths(STRIPE_MODULES, MSG.stripe),
      ...paths(DB_MODULES, MSG.db),
      ...paths(NODE_IO, MSG.pure),
      ...paths(['crypto', 'node:crypto'], MSG.pure),
      ...paths(['fastify', 'ws', 'undici', 'axios', 'node-fetch'], MSG.pure),
    ],
    patterns: [
      APPS_PATTERN,
      SERVICES_PATTERN,
      TESTING_PATTERN,
      {
        group: ['@cassidys/database', '@cassidys/payments', '@cassidys/integrations'],
        message: MSG.pure,
      },
    ],
    syntax: [...MONEY_SYNTAX, ...PURITY_SYNTAX],
  }),

  // contracts depends on zod only.
  area(['packages/contracts/src/**/*.ts'], {
    paths: [
      ...paths(STRIPE_MODULES, MSG.stripe),
      ...paths(DB_MODULES, MSG.db),
      ...paths(NODE_IO, MSG.pure),
    ],
    patterns: [
      {
        group: ['@cassidys/*'],
        message: 'packages/contracts depends only on zod (BLUEPRINT §7.1).',
      },
    ],
    syntax: [...MONEY_SYNTAX, ...PURITY_SYNTAX],
  }),

  // The one file allowed to read the system clock and randomness.
  {
    files: ['packages/domain/src/ports/system.ts'],
    rules: { 'no-restricted-syntax': ['error', ...MONEY_SYNTAX] },
  },

  // Payments: Stripe allowed; still no DB, sockets or apps.
  area(['packages/payments/src/**/*.ts'], {
    paths: [...paths(DB_MODULES, MSG.db), ...paths(NET_MODULES, MSG.net)],
    patterns: [APPS_PATTERN, SERVICES_PATTERN, TESTING_PATTERN],
  }),

  // Hub-side code: DB allowed; Stripe only via @cassidys/payments; no raw sockets except hardware.
  area(
    [
      'apps/api/src/**/*.ts',
      'apps/cloud-api/src/**/*.ts',
      'packages/database/src/**/*.ts',
      'packages/database/migrations/**/*.ts',
      'services/worker/src/**/*.ts',
      'services/sync/src/**/*.ts',
    ],
    {
      paths: [
        ...paths(STRIPE_MODULES, MSG.stripe),
        ...paths(NET_MODULES, MSG.net),
        ...paths(['@cassidys/payments/sandbox'], MSG.sandbox),
      ],
      patterns: [APPS_PATTERN, TESTING_PATTERN],
    },
  ),
  area(['services/hardware/src/**/*.ts'], {
    paths: [...paths(STRIPE_MODULES, MSG.stripe)],
    patterns: [APPS_PATTERN, TESTING_PATTERN],
  }),

  // Test fakes may open sockets (FakePrinter) and talk to a DB (testcontainers).
  area(['packages/testing/src/**/*.ts'], {
    paths: [...paths(STRIPE_MODULES, MSG.stripe)],
    patterns: [APPS_PATTERN],
  }),

  // Browser apps and the UI kit.
  area(BROWSER_SRC, {
    paths: [
      ...paths(STRIPE_MODULES, MSG.stripe),
      ...paths(DB_MODULES, MSG.db),
      ...paths(NODE_IO, 'Browser code cannot use Node built-ins.'),
    ],
    patterns: [
      NODE_ALL_PATTERN,
      APPS_PATTERN,
      SERVICES_PATTERN,
      TESTING_PATTERN,
      { group: ['@cassidys/pricing', '@cassidys/pricing/*'], message: MSG.pricingInClient },
      {
        group: ['@cassidys/database', '@cassidys/payments'],
        message: 'Browser code never touches the DB or payment providers.',
      },
    ],
  }),

  // Test workspaces (tests/*) and package test folders: default rules minus Stripe-in-tests is still
  // enforced (use @cassidys/payments FakeProvider), but DB and sockets are allowed.
  area(
    [
      'tests/*/src/**/*.ts',
      'tests/*/test/**/*.ts',
      'packages/*/test/**/*.ts',
      'apps/*/test/**/*.ts',
      'services/*/test/**/*.ts',
    ],
    {
      paths: [...paths(STRIPE_MODULES, MSG.stripe)],
      patterns: [APPS_PATTERN],
    },
  ),
];
