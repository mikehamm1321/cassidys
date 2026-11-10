/**
 * Cashier browser tests: the POS used the way a person uses it, on a real hub and a real
 * browser (installed Edge, 1024×768), against its own throwaway database. Scripted
 * cashier flows plus a seeded random-tap run that hunts for crashes and tickets that do
 * not add up. Run from the workspace root:
 *
 *   pnpm --filter @cassidys/test-e2e cashier            (TEST_DATABASE_URL must be set)
 *   pnpm --filter @cassidys/test-e2e cashier -- --seed 7 --taps 400 --only monkey
 *
 * It never touches the dev database, the dev hub (4000) or the dev POS (5173): it starts
 * its own hub on 4100, POS on 5190 and admin on 5194, with no Stripe keys or printers, and stops
 * them when done. Report and screenshots: logs/cashier-report.json, logs/cashier-*.png.
 * See docs/runbooks/cashier-browser-tests.md.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { createDb, resetAndMigrate } from '@cassidys/database';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { scenarios, type Cashier } from './scenarios';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const LOGS = join(ROOT, 'logs');
const HUB_PORT = 4100;
const POS_PORT = 5190;
const ADMIN_PORT = 5194;
const HUB = `http://127.0.0.1:${String(HUB_PORT)}`;
const POS = `http://127.0.0.1:${String(POS_PORT)}`;
const ADMIN = `http://127.0.0.1:${String(ADMIN_PORT)}`;
const DB_NAME = 'cassidys_e2e_cashier';
const LOCATION = 'loc_e2e';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

/** Only a local Postgres, and never the dev database. */
function databaseUrl(): string {
  const base = testDatabaseBaseUrl();
  if (base === undefined) throw new Error('Set TEST_DATABASE_URL (see docs/runbooks/dev-setup.md)');
  const host = new URL(base).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host))
    throw new Error(`Cashier tests run only against a local database, not ${host}`);
  return base;
}

/** The environment for the processes we start: no Stripe keys, no dev database. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/STRIPE|DATABASE_URL|^PORT$|^HOST$|LOCATION_ID/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const children: ChildProcess[] = [];
function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString()).slice(-4000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('exit', (code) => {
    if (code !== null && code !== 0 && !stopping)
      console.error(`[cashier] ${name} exited with ${String(code)}:\n${tail}`);
  });
  children.push(child);
  return child;
}
let stopping = false;
function stopAll(): void {
  stopping = true;
  for (const child of children) {
    if (child.pid === undefined || child.exitCode !== null) continue;
    if (process.platform === 'win32')
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
}

async function waitFor(url: string, what: string, child: ChildProcess, ms = 90_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`${what} stopped before it was ready`);
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${what} did not start at ${url} within ${String(ms / 1000)} s`);
}

/** Fresh database, migrated and seeded with Cassidy's menu, dev staff and a pairing code. */
async function prepareDatabase(): Promise<{ url: string; pairingCode: string }> {
  const url = await ensureTestDatabase(databaseUrl(), DB_NAME);
  const db = createDb({ connectionString: url, max: 1 });
  try {
    await resetAndMigrate(db);
  } finally {
    await db.destroy();
  }
  const seed = spawnSync(process.execPath, ['--import', 'tsx', 'seed/dev.ts'], {
    cwd: join(ROOT, 'packages', 'database'),
    env: cleanEnv({ DATABASE_URL: url, LOCATION_ID: LOCATION, NODE_ENV: 'development' }),
    encoding: 'utf8',
  });
  const code = /device pairing code (\d{6})/.exec(seed.stdout)?.[1];
  if (seed.status !== 0 || code === undefined)
    throw new Error(`Seeding failed:\n${seed.stdout}\n${seed.stderr}`);
  return { url, pairingCode: code };
}

/** Browser requests stay on our isolated hub, POS and admin. */
function allowed(input: string): boolean {
  const url = new URL(input);
  return (
    ['http:', 'ws:'].includes(url.protocol) &&
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    [String(HUB_PORT), String(POS_PORT), String(ADMIN_PORT)].includes(url.port)
  );
}

async function main(): Promise<number> {
  await mkdir(LOGS, { recursive: true });
  const only = arg('only');
  const seed = Number(arg('seed') ?? '20261109');
  const taps = Number(arg('taps') ?? '150');
  console.info('[cashier] preparing the database');
  const { url, pairingCode } = await prepareDatabase();

  console.info('[cashier] starting hub and POS');
  const hub = start(
    'hub',
    ['--import', 'tsx', 'src/server.ts'],
    join(ROOT, 'apps', 'api'),
    cleanEnv({
      DATABASE_URL: url,
      LOCATION_ID: LOCATION,
      HOST: '127.0.0.1',
      PORT: String(HUB_PORT),
      NODE_ENV: 'development',
      LOG_LEVEL: 'warn',
    }),
  );
  const vite = join(ROOT, 'apps', 'pos', 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) throw new Error(`Vite not found at ${vite}`);
  const pos = start(
    'pos',
    [vite, '--port', String(POS_PORT), '--strictPort', '--host', '127.0.0.1'],
    join(ROOT, 'apps', 'pos'),
    cleanEnv({
      CASSIDYS_HUB_URL: HUB,
    }),
  );
  await waitFor(`${HUB}/v1/health`, 'The hub', hub);
  await waitFor(POS, 'The POS', pos);
  const admin = start(
    'admin',
    [vite, '--port', String(ADMIN_PORT), '--strictPort', '--host', '127.0.0.1'],
    join(ROOT, 'apps', 'admin'),
    cleanEnv({ CASSIDYS_HUB_URL: HUB }),
  );
  await waitFor(ADMIN, 'The admin', admin);

  let browser: Browser | undefined;
  const results: { name: string; ok: boolean; ms: number; error?: string; screenshot?: string }[] =
    [];
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: arg('headed') === undefined });
    const context: BrowserContext = await browser.newContext({
      viewport: { width: 1024, height: 768 },
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) =>
      allowed(route.request().url()) ? route.continue() : route.abort(),
    );
    const cashier: Cashier = {
      pos: POS,
      hub: HUB,
      admin: ADMIN,
      pairingCode,
      pin: '2345',
      seed,
      taps,
    };
    for (const scenario of scenarios()) {
      if (only !== undefined && !scenario.name.includes(only) && scenario.name !== 'pair') continue;
      const page: Page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error' && !m.text().includes('Failed to load resource'))
          problems.push(`console error: ${m.text()}`);
      });
      const t0 = Date.now();
      try {
        await scenario.run(page, cashier);
        if (problems.length > 0) throw new Error(problems.join('\n'));
        results.push({ name: scenario.name, ok: true, ms: Date.now() - t0 });
        console.info(`  ✓ ${scenario.name} (${String(Date.now() - t0)} ms)`);
      } catch (error) {
        const screenshot = join(LOGS, `cashier-${scenario.name}.png`);
        await page.screenshot({ path: screenshot, fullPage: true }).catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          name: scenario.name,
          ok: false,
          ms: Date.now() - t0,
          error: message,
          screenshot,
        });
        console.error(`  ✗ ${scenario.name}: ${message.split('\n').slice(0, 6).join('\n    ')}`);
        console.error(`    screenshot: ${screenshot}`);
        if (scenario.name === 'pair') break; // nothing else can run unpaired
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    stopAll();
  }
  const failed = results.filter((r) => !r.ok).length;
  await writeFile(
    join(LOGS, 'cashier-report.json'),
    `${JSON.stringify({ at: new Date().toISOString(), seed, taps, results }, null, 2)}\n`,
  );
  console.info(
    `[cashier] ${String(results.length - failed)}/${String(results.length)} passed (seed ${String(seed)}); report logs/cashier-report.json`,
  );
  return failed === 0 && results.length > 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    stopAll();
    console.error(`[cashier] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
