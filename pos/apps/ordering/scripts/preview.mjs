/* global process, console, setInterval, clearInterval */
/**
 * Local preview of the online ordering storefront with a real (placeholder) menu.
 *
 *   node apps/ordering/scripts/preview.mjs [port]      (default port 4120; build first:
 *                                                       pnpm --filter @cassidys/app-ordering build)
 *
 * Starts its OWN in-memory ordering service on 127.0.0.1, serves apps/ordering/dist, publishes the
 * placeholder menu the tests use, and sends a heartbeat every 5 s so the shop shows as open.
 * Keys are random and thrown away; nothing is printed, stored or sent anywhere else. It never
 * contacts a real deployment, the hub or a database. Stop it with Ctrl-C or SIGTERM.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const port = Number(process.argv[2] ?? process.env.PREVIEW_PORT ?? 4120);

if (process.env.PREVIEW_UNDER_TSX !== '1') {
  // The service sources are TypeScript: run this same file under the repo's tsx.
  const tsxEntry = resolve(root, 'apps/cloud-api/node_modules/tsx/dist/esm/index.mjs');
  if (!existsSync(tsxEntry)) {
    console.error('tsx not found: run `pnpm install` first.');
    process.exit(1);
  }
  // Node itself with tsx loaded (no .bin shell shim, which does not run on Windows).
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(tsxEntry).href, fileURLToPath(import.meta.url), String(port)],
    { stdio: 'inherit', env: { ...process.env, PREVIEW_UNDER_TSX: '1' } },
  );
  child.on('error', (err) => {
    console.error(`Could not start the preview: ${err.message}`);
    process.exit(1);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill('SIGTERM'));
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  const load = (path) => import(pathToFileURL(resolve(root, path)).href);
  const { buildOrderingApp, memoryOrderingStore } = await load('packages/ordering/src/index.ts');
  const { placeholderMenuInput } = await load('packages/testing/src/index.ts');
  const { MenuDocumentSchema } = await load('packages/contracts/src/index.ts');
  const { systemClock } = await load('packages/domain/src/index.ts');
  const { loadSite } = await load('apps/cloud-api/src/site.ts');

  const dist = resolve(here, '../dist');
  if (!existsSync(resolve(dist, 'index.html'))) {
    console.error('No build found: run `pnpm --filter @cassidys/app-ordering build` first.');
    process.exit(1);
  }

  const hubKey = randomBytes(32).toString('hex');
  const hub = { authorization: `Bearer ${hubKey}`, 'content-type': 'application/json' };
  const app = buildOrderingApp({
    store: memoryOrderingStore(),
    clock: systemClock,
    hubKey,
    site: loadSite(dist),
  });
  await app.ready();

  const send = async (method, url, payload) => {
    const res = await app.inject({ method, url, headers: hub, payload: JSON.stringify(payload) });
    if (res.statusCode >= 300) throw new Error(`${method} ${url} answered ${res.statusCode}`);
  };
  await send('PUT', '/v1/hub/menu', {
    versionId: '019a4b2c-0000-7000-8000-00000000aa01',
    version: 1,
    publishedAt: new Date().toISOString(),
    storeName: "Cassidy's Pizza",
    phone: '555-0100',
    timeZone: 'America/Los_Angeles',
    document: MenuDocumentSchema.parse(placeholderMenuInput('loc_preview')),
  });
  const beat = () => send('POST', '/v1/hub/heartbeat', { accepting: true }).catch(() => undefined);
  await beat();
  const timer = setInterval(beat, 5000);

  await app.listen({ port, host: '127.0.0.1' });
  console.log(`Preview at http://127.0.0.1:${port}/  (Ctrl-C to stop)`);

  const stop = async () => {
    clearInterval(timer);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
