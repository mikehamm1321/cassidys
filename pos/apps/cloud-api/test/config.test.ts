import { describe, expect, it } from 'vitest';
import { loadConfig, SWEEP_EVERY_MS } from '../src/config';

const KEY = 'k'.repeat(32); // secret-scan: allow (test-only key)

describe('the ordering service`s settings (w87)', () => {
  it('closes an unanswered claimed order after 12 hours unless told otherwise', () => {
    const config = loadConfig({ ORDERING_HUB_KEY: KEY });
    expect(config.claimedStaleMs).toBe(12 * 60 * 60_000);
    expect(config.sweepEveryMs).toBe(SWEEP_EVERY_MS);
    expect(config).toMatchObject({ port: 4100, host: '127.0.0.1', logLevel: 'info' });
    expect(loadConfig({ ORDERING_HUB_KEY: KEY, CLAIMED_STALE_HOURS: '6' }).claimedStaleMs).toBe(
      6 * 60 * 60_000,
    );
  });

  it('refuses a stale time the hub could still be answering in, or one that keeps data for days', () => {
    for (const hours of ['0', '0.5', '49', 'soon', ''])
      expect(() => loadConfig({ ORDERING_HUB_KEY: KEY, CLAIMED_STALE_HOURS: hours })).toThrow(
        /CLAIMED_STALE_HOURS/,
      );
  });

  it('refuses a missing or short hub key without repeating it', () => {
    expect(() => loadConfig({})).toThrow(/ORDERING_HUB_KEY/);
    const short = 'short-secret-value';
    expect(() => loadConfig({ ORDERING_HUB_KEY: short })).toThrow(/32 characters/);
    try {
      loadConfig({ ORDERING_HUB_KEY: short });
    } catch (error) {
      expect(String(error)).not.toContain(short);
    }
    expect(() => loadConfig({ ORDERING_HUB_KEY: KEY, LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
    expect(() => loadConfig({ ORDERING_HUB_KEY: KEY, PORT: 'x' })).toThrow(/PORT/);
  });

  it('reads TRUST_PROXY as a number of proxy hops or a list of proxy addresses (A6-03)', () => {
    const trust = (value: string | undefined) =>
      loadConfig({ ORDERING_HUB_KEY: KEY, TRUST_PROXY: value }).trustProxy;
    // "true" is one hop (the host's own proxy), never "believe every forwarded address".
    expect(trust('true')).toBe(1);
    expect(trust('TRUE')).toBe(1);
    expect(trust('1')).toBe(1);
    expect(trust('2')).toBe(2);
    expect(trust(' 3 ')).toBe(3);
    for (const none of [undefined, '', 'false', 'FALSE', '0'])
      expect(trust(none), String(none)).toBeUndefined();
    expect(trust('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(trust('10.0.0.1, 192.168.0.0/16,fd00::/8, ::1')).toBe(
      '10.0.0.1,192.168.0.0/16,fd00::/8,::1',
    );
    expect(trust('2001:DB8::/32,::ffff:10.0.0.1')).toBe('2001:db8::/32,::ffff:10.0.0.1');
  });

  it('refuses a TRUST_PROXY it cannot read, at start, naming the setting only', () => {
    for (const bad of [
      'yes',
      'on',
      '-1',
      '1.5',
      '1e3',
      'proxy.example.com',
      '10.0.0.0/33',
      'fd00::/129',
      '10.0.0.256',
      '10.0.0.1,',
      '10.0.0.1, nonsense',
      'loopback',
      'fd00:::1',
      '12345::1',
      '1:2:3:4:5:6:7:8:9',
      '010.0.0.1',
    ]) {
      expect(() => loadConfig({ ORDERING_HUB_KEY: KEY, TRUST_PROXY: bad }), bad).toThrow(
        /TRUST_PROXY must be/,
      );
      try {
        loadConfig({ ORDERING_HUB_KEY: KEY, TRUST_PROXY: bad });
      } catch (error) {
        expect(String(error)).not.toContain(bad);
      }
    }
  });
});
