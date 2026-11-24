import { afterEach, describe, expect, it } from 'vitest';
import { buildOrderingApp, memoryOrderingStore } from '@cassidys/ordering';
import { fakeClock } from '@cassidys/testing';
import { loadConfig } from '../src/config';

/**
 * A6-03: the runbook's `TRUST_PROXY=true` must start the service, and each customer behind
 * the host's proxy must get their own limit, while one who writes extra addresses into
 * `x-forwarded-for` still gets theirs.
 */
const KEY = 'hub-key-for-proxy-tests-0123456789abcdef'; // secret-scan: allow (test-only key)
const PROXY = '10.0.0.1';

describe('the service behind the host`s proxy (A6-03)', () => {
  let app: ReturnType<typeof buildOrderingApp> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const start = async (trustProxyText: string) => {
    const config = loadConfig({ ORDERING_HUB_KEY: KEY, TRUST_PROXY: trustProxyText });
    app = buildOrderingApp({
      store: memoryOrderingStore(),
      clock: fakeClock('2026-11-10T22:00:00Z'),
      hubKey: config.hubKey,
      quotesPerMinute: 2,
      ...(config.trustProxy === undefined ? {} : { trustProxy: config.trustProxy }),
    });
    await app.ready();
    return app;
  };
  /** A quote through the proxy; 429 is the limit, anything else got past it. */
  const quote = async (forwardedFor: string) =>
    (
      await app!.inject({
        method: 'POST',
        url: '/v1/quote',
        remoteAddress: PROXY,
        headers: { 'x-forwarded-for': forwardedFor },
        payload: { cart: { lines: [] }, fulfillmentType: 'PICKUP' },
      })
    ).statusCode;

  it('starts with TRUST_PROXY=true, as the runbook says to set it', async () => {
    await expect(start('true')).resolves.toBeDefined();
  });

  it('gives two customers behind one proxy their own limits; a forged chain does not escape', async () => {
    await start('true');
    const alice = '198.51.100.1',
      bob = '198.51.100.2';
    expect(await quote(alice)).not.toBe(429);
    expect(await quote(alice)).not.toBe(429);
    expect(await quote(alice)).toBe(429);
    // Another customer through the same proxy is not held back by the first.
    expect(await quote(bob)).not.toBe(429);
    // The proxy appends the real address last; whatever the customer wrote before it is not
    // believed, so a made-up address in front does not buy a fresh limit.
    expect(await quote(`203.0.113.99, ${alice}`)).toBe(429);
    expect(await quote(`203.0.113.98, 203.0.113.97, ${alice}`)).toBe(429);
    expect(await quote(`${bob}, ${alice}`)).toBe(429);
  });

  it('with no TRUST_PROXY everyone behind the proxy is one address (why the runbook sets it)', async () => {
    await start('false');
    expect(await quote('198.51.100.1')).not.toBe(429);
    expect(await quote('198.51.100.2')).not.toBe(429);
    expect(await quote('198.51.100.3')).toBe(429);
  });

  it('two hops: the customer is the address the outer proxy saw, still not one they wrote', async () => {
    await start('2');
    const cdn = '192.0.2.50';
    expect(await quote(`198.51.100.1, ${cdn}`)).not.toBe(429);
    expect(await quote(`198.51.100.1, ${cdn}`)).not.toBe(429);
    expect(await quote(`198.51.100.1, ${cdn}`)).toBe(429);
    expect(await quote(`203.0.113.99, 198.51.100.1, ${cdn}`)).toBe(429);
    expect(await quote(`198.51.100.2, ${cdn}`)).not.toBe(429);
  });

  it('a proxy address list trusts only that proxy', async () => {
    await start('10.0.0.0/8');
    expect(await quote('198.51.100.1')).not.toBe(429);
    expect(await quote('198.51.100.1')).not.toBe(429);
    expect(await quote('198.51.100.2')).not.toBe(429);
    expect(await quote('198.51.100.1')).toBe(429);
  });
});
