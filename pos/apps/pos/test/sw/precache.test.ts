import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as workerSide from '../../src/sw/manifest';
import type { WorkerManifest } from '../../src/sw/manifest';

/**
 * The build helpers in `vite.config.ts`. That file belongs to the node TypeScript project
 * this one references, so a static import would be checked against its unbuilt output; it is
 * loaded at run time instead, with its shape written out here.
 */
interface BuildHelpers {
  WORKER_FILE: string;
  MANIFEST_PLACEHOLDER: string;
  precacheFiles: (base: string, emitted: readonly string[]) => string[];
  buildIdOf: (
    entries: readonly { path: string; digest: string }[],
    hash: (text: string) => string,
  ) => string;
  injectManifest: (code: string, manifest: WorkerManifest) => string;
  isModuleCode: (code: string) => boolean;
}
const configPath = '../../vite.config';
const {
  MANIFEST_PLACEHOLDER,
  WORKER_FILE,
  buildIdOf,
  injectManifest,
  isModuleCode,
  precacheFiles,
} = (await import(/* @vite-ignore */ configPath)) as BuildHelpers;

/** Backlog 3: the list the build writes into the POS service worker. */
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('the precache list', () => {
  const emitted = [
    'index.html',
    'assets/index-BUh6tYRv.js',
    'assets/index-BUh6tYRv.js.map',
    'assets/index-xPvOTZWT.css',
    'assets/mapbox-gl-BxTvxrrx.js',
    'assets/pepperoni-BzGNuxNH.webp',
    'icons/icon-192.png',
    'icons/icon.svg',
    'manifest.webmanifest',
    'sw.js',
    'sw.js.map',
    '.vite/manifest.json',
    'assets/.hidden',
    'stray.txt',
  ];

  it('keeps the page, the hashed files, the icons and the manifest, under the app base, sorted', () => {
    expect(precacheFiles('/pos/', emitted)).toEqual([
      '/pos/assets/index-BUh6tYRv.js',
      '/pos/assets/index-xPvOTZWT.css',
      '/pos/assets/mapbox-gl-BxTvxrrx.js',
      '/pos/assets/pepperoni-BzGNuxNH.webp',
      '/pos/icons/icon-192.png',
      '/pos/icons/icon.svg',
      '/pos/index.html',
      '/pos/manifest.webmanifest',
    ]);
  });

  it('never the worker, source maps or hidden files; Windows separators and duplicates are fine', () => {
    const files = precacheFiles('/pos/', [...emitted, 'icons\\icon-512.png', 'index.html']);
    expect(files).not.toContain('/pos/sw.js');
    expect(files.some((f) => f.endsWith('.map'))).toBe(false);
    expect(files.some((f) => f.includes('/.'))).toBe(false);
    expect(files).toContain('/pos/icons/icon-512.png');
    expect(files.filter((f) => f === '/pos/index.html')).toHaveLength(1);
  });

  it('the build id follows the content: same files, same id; any change, a new id', () => {
    const a = [
      { path: '/pos/index.html', digest: sha('<html>1') },
      { path: '/pos/icons/icon.svg', digest: sha('<svg/>') },
    ];
    const id = buildIdOf(a, sha);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(buildIdOf([...a].reverse(), sha)).toBe(id);
    expect(buildIdOf([{ ...a[0]!, digest: sha('<html>2') }, a[1]!], sha)).not.toBe(id);
    // The icon is not hashed in its name: a new icon alone is still a new build.
    expect(buildIdOf([a[0]!, { ...a[1]!, digest: sha('<svg>new</svg>') }], sha)).not.toBe(id);
  });

  it('writes the manifest into the worker in place of the one placeholder', () => {
    const manifest = { buildId: 'abc', base: '/pos/', files: ['/pos/index.html'] };
    const code = `var m=${MANIFEST_PLACEHOLDER};self.x=m;`;
    const built = injectManifest(code, manifest);
    expect(built).toBe(`var m=${JSON.stringify(manifest)};self.x=m;`);
    expect(() => injectManifest('var m=1;', manifest)).toThrow(/exactly once/);
    expect(() =>
      injectManifest(`${MANIFEST_PLACEHOLDER};${MANIFEST_PLACEHOLDER}`, manifest),
    ).toThrow(/exactly once/);
  });

  it('refuses a worker that would need module loading', () => {
    expect(isModuleCode('function e(){}self.addEventListener(`fetch`,e);')).toBe(false);
    expect(isModuleCode('import{a as e}from"./x.js";e();')).toBe(true);
    expect(isModuleCode('var a=1;export{a};')).toBe(true);
    expect(isModuleCode('import "./side.js";')).toBe(true);
  });

  it('the build and the worker agree on the file name and the placeholder', () => {
    expect(WORKER_FILE).toBe(workerSide.WORKER_FILE);
    expect(MANIFEST_PLACEHOLDER).toBe(workerSide.MANIFEST_PLACEHOLDER);
    const source = readFileSync(join(__dirname, '../../src/sw/worker.ts'), 'utf8');
    // Declared once and read once: the build replaces exactly one occurrence in the output.
    expect(source).toContain(`declare const ${MANIFEST_PLACEHOLDER}: WorkerManifest;`);
    expect(source.split(MANIFEST_PLACEHOLDER)).toHaveLength(3);
    // No skipWaiting and no clients.claim: a new worker never takes over a running page.
    expect(source).not.toMatch(/skipWaiting\s*\(/);
    expect(source).not.toMatch(/clients\.claim\s*\(/);
  });
});
