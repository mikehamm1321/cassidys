import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/*
 * Backlog 3: the POS service worker's build step. These helpers live here, not in `src/sw`,
 * because this file's TypeScript project cannot import from `src`; the tests import them
 * from this file. `src/sw/manifest.ts` has the worker's side of the same names.
 */

/** The worker's file name at the app root (its scope is then the app, with no extra header). */
export const WORKER_FILE = 'sw.js';
/** The name in `src/sw/worker.ts` replaced with the manifest. */
export const MANIFEST_PLACEHOLDER = '__CASSIDYS_SW_MANIFEST__';

export interface WorkerManifest {
  buildId: string;
  base: string;
  files: string[];
}

/**
 * Of the files a build wrote (paths relative to `dist`, `/` separated), the ones the shell
 * needs: the page, the hashed files under `assets/`, the icons and the manifest. Never the
 * worker itself, source maps (a production hub refuses them), or hidden files.
 */
export function precacheFiles(base: string, emitted: readonly string[]): string[] {
  const keep = new Set<string>();
  for (const raw of emitted) {
    const name = raw.replaceAll('\\', '/').replace(/^\/+/, '');
    if (name === '' || name.endsWith('/')) continue;
    const parts = name.split('/');
    if (parts.some((part) => part.startsWith('.'))) continue;
    if (name.toLowerCase().endsWith('.map')) continue;
    if (name === WORKER_FILE) continue;
    const shell =
      name === 'index.html' ||
      name === 'manifest.webmanifest' ||
      parts[0] === 'assets' ||
      parts[0] === 'icons';
    if (shell) keep.add(`${base}${name}`);
  }
  return [...keep].sort();
}

/**
 * A build id from each saved file's path and a digest of its content: the same build gives
 * the same id (and the same `sw.js`, so the browser sees no update); any changed file gives
 * a new one.
 */
export function buildIdOf(
  entries: readonly { path: string; digest: string }[],
  hash: (text: string) => string,
): string {
  const lines = entries
    .map((entry) => `${entry.path}\u0000${entry.digest}`)
    .sort()
    .join('\n');
  return hash(lines).slice(0, 16);
}

/** Puts the manifest into the built worker; refuses a worker without exactly one placeholder. */
export function injectManifest(code: string, manifest: WorkerManifest): string {
  const parts = code.split(MANIFEST_PLACEHOLDER);
  if (parts.length !== 2)
    throw new Error(
      `The service worker must name ${MANIFEST_PLACEHOLDER} exactly once (found ${String(parts.length - 1)})`,
    );
  return parts.join(JSON.stringify(manifest));
}

/** True when built code would not run as a classic worker script (it imports or exports). */
export function isModuleCode(code: string): boolean {
  return /(^|[;}\n])\s*(import\s*[{*\w'"`]|export\s*[{*\w])/.test(code);
}

/** Every file under `dir`, as `/`-separated paths relative to it. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
}

const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * Builds the POS service worker (`src/sw/worker.ts`) into `sw.js` at the app root and writes
 * into it the list of files to save at install and a build id from their content.
 */
function posServiceWorker(): Plugin {
  let base = '/';
  let publicDir = '';
  let root = '';
  return {
    name: 'cassidys-pos-service-worker',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      base = config.base;
      publicDir = config.publicDir;
      root = config.root;
    },
    buildStart() {
      this.emitFile({
        type: 'chunk',
        id: resolve(root, 'src/sw/worker.ts'),
        fileName: WORKER_FILE,
      });
    },
    generateBundle(_options, bundle) {
      const worker = bundle[WORKER_FILE];
      if (worker?.type !== 'chunk') throw new Error(`${WORKER_FILE} was not built`);
      // A service worker registered as a classic script cannot import anything.
      if (
        worker.imports.length > 0 ||
        worker.dynamicImports.length > 0 ||
        isModuleCode(worker.code)
      )
        throw new Error(`${WORKER_FILE} must be one plain script (it imports or exports)`);
      if (bundle['index.html'] === undefined) throw new Error('index.html is not in the build');
      const contents = new Map<string, string | Uint8Array>();
      for (const [name, file] of Object.entries(bundle))
        if (name !== WORKER_FILE)
          contents.set(name, file.type === 'chunk' ? file.code : file.source);
      if (publicDir !== '')
        for (const name of filesUnder(publicDir))
          if (!contents.has(name)) contents.set(name, readFileSync(join(publicDir, name)));
      const files = precacheFiles(base, [...contents.keys()]);
      const byPath = new Map([...contents].map(([name, data]) => [`${base}${name}`, data]));
      const buildId = buildIdOf(
        files.map((path) => ({ path, digest: digest(byPath.get(path) ?? '') })),
        digest,
      );
      worker.code = injectManifest(worker.code, { buildId, base, files });
    },
  };
}

/**
 * Employee POS terminal (BLUEPRINT §13). In development the browser talks to
 * the hub API through the `/v1` proxy, so no CORS is needed and the hub can
 * serve the built app later.
 */
// M10-T03: built for the hub, which serves this app at /pos/; the dev server stays at /.
const devCert = process.env['CASSIDYS_DEV_HTTPS_CERT'];
const devKey = process.env['CASSIDYS_DEV_HTTPS_KEY'];

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/pos/' : '/',
  plugins: [react(), posServiceWorker()],
  server: {
    port: 5173,
    // Home testing from a second computer: a browser only gives a page from another machine
    // what the POS needs (crypto.randomUUID) over https. Point these at a throwaway
    // certificate and its key (PEM files kept outside the repo). The shop's hub has its own.
    ...(devCert !== undefined && devKey !== undefined
      ? { https: { cert: readFileSync(devCert), key: readFileSync(devKey) } }
      : {}),
    proxy: {
      // CASSIDYS_HUB_URL: the cashier browser tests point a second POS at their own hub.
      '/v1': {
        target: process.env['CASSIDYS_HUB_URL'] ?? 'http://127.0.0.1:4000',
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    // The full check runs every package at once; under that load a PostgreSQL or screen test
    // that takes one second alone has passed the default 5 s. The limit is not what a test proves.
    testTimeout: 20_000,
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
