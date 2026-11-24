import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { abortedRequestLog } from '../src/request-abort';

/**
 * R-102 (printer bench test, 2026-11-23): a sign-in took 15 seconds because the database
 * stalled on its writes; the screen stopped waiting after 8 and said "Cannot reach the hub",
 * and the hub's log had no line at all for how that request ended. Now a request whose
 * screen gave up before the answer leaves one warning: the method, the route's pattern
 * (never the address as typed, which can carry a phone number) and how long it had waited.
 */
describe('a request the screen gave up on (R-102)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start() {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inHandler = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const built = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' }),
    });
    app = built;
    built.get('/slow/:id', { config: { public: true } }, async () => {
      entered();
      await held;
      return { ok: true };
    });
    built.get('/quick', { config: { public: true } }, () => ({ ok: true }));
    const warn = vi.spyOn(built.log, 'warn');
    /** The warnings about a screen that gave up: [fields, message] each. */
    const aborted = (): (readonly unknown[])[] =>
      (warn.mock.calls as (readonly unknown[])[]).filter((call) =>
        String(call[1]).includes('stopped waiting'),
      );
    await built.listen({ host: '127.0.0.1', port: 0 });
    const { port } = built.server.address() as AddressInfo;
    return { aborted, port, release, inHandler };
  }

  it('leaves one warning with the route pattern and the wait, not the typed address', async () => {
    const { aborted, port, release, inHandler } = await start();
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/slow/831-555-0100?phone=8315550100',
      headers: { 'x-request-id': 'abort-test-1' },
    });
    req.on('error', () => undefined);
    req.end();
    await inHandler;
    req.destroy();
    await vi.waitFor(() => {
      expect(aborted()).toHaveLength(1);
    });
    const [fields, message] = aborted()[0] as [Record<string, unknown>, string];
    expect(message).toBe('the screen stopped waiting before the hub answered');
    expect(fields).toMatchObject({
      requestId: 'abort-test-1',
      method: 'GET',
      route: '/slow/:id',
    });
    expect(typeof fields['waitedMs']).toBe('number');
    expect(fields['waitedMs']).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(fields)).not.toContain('555');
    release();
  });

  it('says nothing for a request that was answered', async () => {
    const { aborted, port, release } = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/quick' }, (res) => {
        res.resume();
        res.on('end', () => {
          resolve(res.statusCode ?? 0);
        });
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(200);
    expect(aborted()).toHaveLength(0);
    release();
  });

  it('says nothing when a live feed closes, and never a negative or missing wait', () => {
    const request = { id: 'r1', method: 'GET', routePattern: '/ws', upgrade: undefined };
    expect(abortedRequestLog({ ...request, upgrade: 'websocket' }, 100, 9000)).toBeUndefined();
    expect(abortedRequestLog(request, 100, 8100.4)).toEqual({
      requestId: 'r1',
      method: 'GET',
      route: '/ws',
      waitedMs: 8000,
    });
    expect(abortedRequestLog({ ...request, routePattern: undefined }, undefined, 50)).toEqual({
      requestId: 'r1',
      method: 'GET',
      route: 'unmatched',
      waitedMs: 0,
    });
    expect(abortedRequestLog(request, 200, 100)?.waitedMs).toBe(0);
  });
});
