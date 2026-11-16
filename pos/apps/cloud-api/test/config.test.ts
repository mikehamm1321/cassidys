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
});
