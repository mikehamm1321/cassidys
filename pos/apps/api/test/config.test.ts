import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config';

describe('loadConfig', () => {
  it('applies defaults when nothing is set', () => {
    const c = loadConfig({});
    expect(c).toMatchObject({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: 4000,
      LOG_LEVEL: 'info',
      LOCATION_ID: 'loc_main',
    });
    expect(c.DATABASE_URL).toBeUndefined();
  });

  // Note 13 (owner, 2026-11-25): "when i finished it no reciept printed out".
  it('prints the customer receipt by itself unless the hub says off', () => {
    expect(loadConfig({}).RECEIPT_AUTO_PRINT).toBe('on');
    expect(loadConfig({ RECEIPT_AUTO_PRINT: 'off' }).RECEIPT_AUTO_PRINT).toBe('off');
  });

  it('coerces PORT and accepts a postgres URL', () => {
    const c = loadConfig({ PORT: '5055', DATABASE_URL: 'postgres://u:p@localhost:5432/cassidys' });
    expect(c.PORT).toBe(5055);
    expect(c.DATABASE_URL).toBe('postgres://u:p@localhost:5432/cassidys');
  });

  it('keeps card payments off by default and needs every sandbox setting to turn them on', () => {
    expect(loadConfig({}).CARD_PAYMENTS).toBe('off');
    expect(loadConfig({}).PAYMENT_RECOVERY_MS).toBe(2000);
    const sandbox = {
      CARD_PAYMENTS: 'sandbox',
      STRIPE_RESTRICTED_KEY: 'rk_test_Synthetic0Key', // secret-scan: allow
      STRIPE_ACCOUNT_ID: 'acct_Synthetic',
      STRIPE_TERMINAL_LOCATION_ID: 'tml_Synthetic',
      STRIPE_READER_ID: 'tmr_Synthetic',
    };
    expect(loadConfig(sandbox)).toMatchObject({ CARD_PAYMENTS: 'sandbox' });
    try {
      loadConfig({ ...sandbox, STRIPE_READER_ID: undefined });
      throw new Error('expected a ConfigError');
    } catch (e) {
      expect((e as ConfigError).problems).toEqual([
        'STRIPE_READER_ID: required when CARD_PAYMENTS=sandbox',
      ]);
    }
  });

  it('refuses live or secret Stripe keys without echoing them', () => {
    // Deliberately fake keys: the config must refuse them without echoing them.
    const fakes = ['sk_live_Danger0Value', 'rk_live_Danger0Value', 'sk_test_Danger0Value']; // secret-scan: allow
    for (const key of fakes) {
      try {
        loadConfig({ STRIPE_RESTRICTED_KEY: key });
        throw new Error('expected a ConfigError');
      } catch (e) {
        const err = e as ConfigError;
        expect(err.problems).toEqual(['STRIPE_RESTRICTED_KEY: must be a restricted TEST key']);
        expect(err.message).not.toContain('Danger0Value');
      }
    }
  });

  it('rejects bad values, naming the variable but never echoing the value', () => {
    const attempt = (): unknown =>
      loadConfig({ PORT: '99999', DATABASE_URL: 'mysql://secret-host/db', NODE_ENV: 'staging' });
    expect(attempt).toThrow(ConfigError);
    try {
      attempt();
    } catch (e) {
      const err = e as ConfigError;
      expect(err.problems.some((p) => p.startsWith('PORT:'))).toBe(true);
      expect(err.problems.some((p) => p.startsWith('DATABASE_URL:'))).toBe(true);
      expect(err.problems.some((p) => p.startsWith('NODE_ENV:'))).toBe(true);
      expect(err.message).not.toContain('secret-host');
      expect(err.message).not.toContain('99999');
    }
  });
});
