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

  it('coerces PORT and accepts a postgres URL', () => {
    const c = loadConfig({ PORT: '5055', DATABASE_URL: 'postgres://u:p@localhost:5432/cassidys' });
    expect(c.PORT).toBe(5055);
    expect(c.DATABASE_URL).toBe('postgres://u:p@localhost:5432/cassidys');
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
