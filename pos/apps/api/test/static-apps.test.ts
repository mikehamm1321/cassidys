import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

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
    // Windows short names (8.3) reach `.env` without a dot in the request (review finding).
    '/pos/ENV~1',
    '/pos/env~1',
  ])('never serves anything outside the app or hidden: %s', async (url) => {
    const res = await get(url);
    expect(res.body).not.toContain(OUTSIDE_TEXT);
    expect(res.body).not.toContain('NOT=public');
    expect([400, 404]).toContain(res.statusCode);
  });

  it('serves nothing for an app that was not built, and leaves the API alone', async () => {
    expect((await get('/kds/')).statusCode).toBe(404);
    const health = await get('/v1/health');
    expect(health.statusCode).toBe(200);
    expect(health.headers['content-type']).toMatch(/json/);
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
});
