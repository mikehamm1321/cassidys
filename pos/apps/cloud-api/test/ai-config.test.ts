import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

/** M7-T13: the AI phone agent's settings on the ordering service. */
const HUB = 'k'.repeat(32); // secret-scan: allow (test-only key)
const AGENT = 'a'.repeat(40); // secret-scan: allow (test-only key)

describe('the ordering service`s AI agent settings (M7-T13)', () => {
  it('has no agent without its key, and the hub`s limits by default', () => {
    const config = loadConfig({ ORDERING_HUB_KEY: HUB });
    expect(config.agentKey).toBeUndefined();
    expect(config.ai).toEqual({
      createsPerMinute: 20,
      quotesPerMinute: 120,
      maxItems: 30,
      maxTotalCents: 30_000,
      maxWaiting: 10,
    });
    const set = loadConfig({
      ORDERING_HUB_KEY: HUB,
      ORDERING_AGENT_KEY: AGENT,
      AI_ORDER_CREATES_PER_MINUTE: '5',
      AI_ORDER_QUOTES_PER_MINUTE: '50',
      AI_ORDER_MAX_ITEMS: '12',
      AI_ORDER_MAX_TOTAL_CENTS: '15000',
      AI_ORDER_MAX_WAITING: '3',
    });
    expect(set.agentKey).toBe(AGENT);
    expect(set.ai).toEqual({
      createsPerMinute: 5,
      quotesPerMinute: 50,
      maxItems: 12,
      maxTotalCents: 15_000,
      maxWaiting: 3,
    });
  });

  it('refuses a short agent key, or the hub`s key, without repeating it', () => {
    const short = 'short-agent-value';
    for (const [value, words] of [
      [short, /32 characters/],
      [HUB, /must differ/],
    ] as const) {
      let message = '';
      try {
        loadConfig({ ORDERING_HUB_KEY: HUB, ORDERING_AGENT_KEY: value });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(words);
      expect(message).toMatch(/ORDERING_AGENT_KEY/);
      expect(message).not.toContain(value);
    }
  });

  it('refuses limits out of range, naming the setting', () => {
    for (const [name, value] of [
      ['AI_ORDER_CREATES_PER_MINUTE', '0'],
      ['AI_ORDER_QUOTES_PER_MINUTE', 'lots'],
      ['AI_ORDER_MAX_ITEMS', '2.5'],
      ['AI_ORDER_MAX_TOTAL_CENTS', '99'],
      ['AI_ORDER_MAX_WAITING', ''],
    ] as const)
      expect(() => loadConfig({ ORDERING_HUB_KEY: HUB, [name]: value })).toThrow(name);
  });
});
