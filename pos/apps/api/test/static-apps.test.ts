import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { pagePolicy } from '../src/routes/apps';

/**
 * M10-T03: the hub serves the built POS, kitchen, admin and driver apps from its own address
 * (BLUEPRINT §5: "Hub serves the POS over HTTPS"), so a terminal needs only the hub's address.
 */
describe('the hub serves the built apps (M10-T03)', () => {
  let root: string;
  let app: FastifyInstance;
  const OUTSIDE_TEXT = 'outside the app folder';

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cassidys-apps-'));
    const dist = join(root, 'apps', 'pos', 'dist');
    await mkdir(join(dist, 'assets'), { recursive: true });
    await writeFile(join(dist, 'index.html'), '<!doctype html><title>POS</title>');
    await writeFile(join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
    await writeFile(join(dist, 'assets', 'index-abc123.js.map'), '{}');
    await writeFile(join(dist, 'assets', 'logo.svg'), '<svg/>');
    await writeFile(join(dist, '.env'), 'NOT=public');
    await writeFile(join(root, 'apps', 'pos', 'secret.txt'), OUTSIDE_TEXT);
    await writeFile(join(root, 'secret.txt'), OUTSIDE_TEXT);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test', APPS_ROOT: root }),
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const get = (url: string) => app.inject({ method: 'GET', url });

  it('serves the app page fresh and its hashed files for a year', async () => {
    const page = await get('/pos/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.headers['cache-control']).toBe('no-cache');
    expect(page.body).toContain('<title>POS</title>');
    const js = await get('/pos/assets/index-abc123.js');
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toMatch(/^text\/javascript/);
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect((await get('/pos/assets/logo.svg')).headers['content-type']).toMatch(/^image\/svg\+xml/);
  });

  it('locks the app pages to the hub: scripts, styles and the API from it only', async () => {
    const page = await get('/pos/');
    const policy = String(page.headers['content-security-policy']);
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    // Plain HTTP (no certificate here): no HSTS, which would lock browsers out.
    expect(page.headers['strict-transport-security']).toBeUndefined();
  });

  it('sends the hub root and a bare app name to the app', async () => {
    const top = await get('/');
    expect(top.statusCode).toBe(302);
    expect(top.headers.location).toBe('/pos/');
    const bare = await get('/pos');
    expect(bare.statusCode).toBe(301);
    expect(bare.headers.location).toBe('/pos/');
  });

  it('answers an app address that is not a file with the app page; a missing file is 404', async () => {
    const screen = await get('/pos/orders/today');
    expect(screen.statusCode).toBe(200);
    expect(screen.body).toContain('<title>POS</title>');
    expect((await get('/pos/assets/missing.js')).statusCode).toBe(404);
  });

  it.each([
    '/pos/../secret.txt',
    '/pos/%2e%2e/secret.txt',
    '/pos/..%2fsecret.txt',
    '/pos/%2e%2e%2f%2e%2e%2fsecret.txt',
    '/pos/..%5csecret.txt',
    '/pos/assets/..%5c..%5csecret.txt',
    '/pos/%00secret.txt',
    '/pos/.env',
    '/pos/assets/%2e%2e/%2e%2e/%2e%2e/secret.txt',
  ])('never serves anything outside the app or hidden: %s', async (url) => {
    const res = await get(url);
    expect(res.body).not.toContain(OUTSIDE_TEXT);
    expect(res.body).not.toContain('NOT=public');
    expect([400, 404]).toContain(res.statusCode);
  });

  // Windows short names (8.3) reach `.env` without a dot in the request (review finding).
  // Only Windows has them: there the request must be refused. Anywhere else `ENV~1` is just
  // a name that is not a file, which gets the app page like any other screen address, and
  // the hidden file's text must still never come back (GitHub's check runs on Linux).
  it.each(['/pos/ENV~1', '/pos/env~1'])(
    'never serves a hidden file by its short name: %s',
    async (url) => {
      const res = await get(url);
      expect(res.body).not.toContain(OUTSIDE_TEXT);
      expect(res.body).not.toContain('NOT=public');
      if (process.platform === 'win32') {
        expect([400, 404]).toContain(res.statusCode);
      } else {
        expect([200, 400, 404]).toContain(res.statusCode);
        if (res.statusCode === 200) expect(res.headers['content-type']).toMatch(/text\/html/);
      }
    },
  );

  it('serves nothing for an app that was not built, and leaves the API alone', async () => {
    expect((await get('/kds/')).statusCode).toBe(404);
    const health = await get('/v1/health');
    expect(health.statusCode).toBe(200);
    expect(health.headers['content-type']).toMatch(/json/);
  });

  it('lets no page reach Mapbox while the hub has no map token', async () => {
    const policy = String((await get('/pos/')).headers['content-security-policy']);
    expect(policy).not.toContain('mapbox');
    expect(policy).not.toContain('blob:');
    expect(policy).toContain("connect-src 'self' ws: wss:;");
  });

  it('with a public map token, only the POS and back office pages may reach Mapbox, and only for the map (ADR-0016, ADR-0017)', async () => {
    for (const [name, title] of [
      ['admin', 'Admin'],
      ['kds', 'Kitchen'],
      ['driver', 'Driver'],
    ]) {
      await mkdir(join(root, 'apps', String(name), 'dist'), { recursive: true });
      await writeFile(
        join(root, 'apps', String(name), 'dist', 'index.html'),
        `<title>${String(title)}</title>`,
      );
    }
    const mapped = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'loc_test',
        APPS_ROOT: root,
        MAPBOX_TOKEN: `pk.${'a'.repeat(40)}.${'b'.repeat(22)}`, // synthetic; secret-scan: allow
      }),
    });
    try {
      await mapped.ready();
      const pos = String(
        (await mapped.inject({ method: 'GET', url: '/pos/' })).headers['content-security-policy'],
      );
      expect(pos).toContain(
        "connect-src 'self' ws: wss: https://api.mapbox.com https://*.tiles.mapbox.com https://events.mapbox.com;",
      );
      expect(pos).toContain("worker-src 'self' blob:;");
      expect(pos).toContain("child-src 'self' blob:;");
      expect(pos).toContain("img-src 'self' data: blob:;");
      // Scripts still come from the hub only.
      expect(pos).toContain("script-src 'self';");
      expect(pos).not.toContain('pk.');
      // The back office draws the delivery area editor's map: the same allowance, no wider.
      const admin = String(
        (await mapped.inject({ method: 'GET', url: '/admin/' })).headers['content-security-policy'],
      );
      expect(admin).toBe(pos);
      for (const other of ['kds', 'driver']) {
        const response = await mapped.inject({ method: 'GET', url: `/${other}/` });
        expect(response.statusCode).toBe(200);
        const policy = String(response.headers['content-security-policy']);
        expect(policy).not.toContain('mapbox');
        expect(policy).not.toContain('blob:');
      }
    } finally {
      await mapped.close();
    }
  });

  it('a secret map token opens no page to Mapbox', async () => {
    const secret = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'loc_test',
        APPS_ROOT: root,
        MAPBOX_TOKEN: `sk.${'a'.repeat(40)}.${'b'.repeat(22)}`, // synthetic; secret-scan: allow
      }),
    });
    try {
      await secret.ready();
      const pos = String(
        (await secret.inject({ method: 'GET', url: '/pos/' })).headers['content-security-policy'],
      );
      expect(pos).not.toContain('mapbox');
    } finally {
      await secret.close();
    }
  });

  it('keeps source maps off a production hub', async () => {
    expect((await get('/pos/assets/index-abc123.js.map')).statusCode).toBe(200);
    const prod = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test', APPS_ROOT: root }),
      apps: { sourceMaps: false },
    });
    try {
      await prod.ready();
      expect(
        (await prod.inject({ method: 'GET', url: '/pos/assets/index-abc123.js.map' })).statusCode,
      ).toBe(404);
      for (const url of ['/pos/assets/index-abc123.js.MAP', '/pos/assets/INDEX-~1.MAP'])
        expect((await prod.inject({ method: 'GET', url })).statusCode).toBe(404);
    } finally {
      await prod.close();
    }
  });

  describe('the POS service worker (backlog 3)', () => {
    beforeAll(async () => {
      const dist = join(root, 'apps', 'pos', 'dist');
      await writeFile(join(dist, 'sw.js'), 'self.addEventListener("fetch", () => {});');
      await mkdir(join(dist, 'icons'), { recursive: true });
      await writeFile(join(dist, 'icons', 'icon.svg'), '<svg/>');
      await writeFile(join(dist, 'assets', 'sw.js'), 'console.log(2)');
    });

    it('is served as a script and never kept by the browser, so a new build is seen at once', async () => {
      const worker = await get('/pos/sw.js');
      expect(worker.statusCode).toBe(200);
      // Browsers refuse a service worker that is not served as JavaScript.
      expect(worker.headers['content-type']).toMatch(/^text\/javascript/);
      expect(worker.headers['cache-control']).toBe('no-cache');
      // At the app root its scope is /pos/ by default: no Service-Worker-Allowed is sent.
      expect(worker.headers['service-worker-allowed']).toBeUndefined();
      // Only the root file: the other files keep their caching.
      expect((await get('/pos/assets/sw.js')).headers['cache-control']).toBe(
        'public, max-age=31536000, immutable',
      );
      expect((await get('/pos/icons/icon.svg')).headers['cache-control']).toBe(
        'public, max-age=3600',
      );
      expect((await get('/pos/sw.js?v=2')).headers['cache-control']).toBe('no-cache');
    });

    it.each([
      ['without a map token', false],
      ['with a map token', true],
    ])('the page policy lets the POS start its worker from the hub only (%s)', (_label, map) => {
      const sources = workerSources(pagePolicy(map));
      expect(sources).toContain("'self'");
      expect(sources).not.toContain('*');
      expect(sources.some((source) => source.startsWith('http'))).toBe(false);
    });

    it('the POS page carries that policy', async () => {
      const policy = String((await get('/pos/')).headers['content-security-policy']);
      expect(workerSources(policy)).toEqual(["'self'"]);
    });
  });
});

/**
 * The sources a page may start a worker from, by the CSP fallback chain for workers
 * (CSP level 3, "worker-src"): worker-src, else child-src, else script-src, else default-src.
 */
function workerSources(policy: string): string[] {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name !== undefined && name !== '' && !directives.has(name)) directives.set(name, values);
  }
  for (const name of ['worker-src', 'child-src', 'script-src', 'default-src']) {
    const found = directives.get(name);
    if (found !== undefined) return found;
  }
  return [];
}
