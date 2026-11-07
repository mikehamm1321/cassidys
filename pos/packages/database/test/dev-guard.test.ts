import { describe, expect, it } from 'vitest';
import { assertDevDatabase } from '../src/db';

describe('assertDevDatabase', () => {
  it('allows local hosts outside production', () => {
    for (const url of [
      'postgres://u:p@localhost:5432/x',
      'postgres://u:p@127.0.0.1/x',
      'postgresql://u:p@db:5432/x',
      'postgres://u:p@hub.localhost/x',
    ]) {
      expect(() => {
        assertDevDatabase(url, 'development');
      }).not.toThrow();
    }
  });

  it('refuses production and remote hosts', () => {
    expect(() => {
      assertDevDatabase('postgres://u:p@localhost/x', 'production');
    }).toThrow(/production/);
    expect(() => {
      assertDevDatabase('postgres://u:p@hub.cassidys.lan:5432/x', 'development');
    }).toThrow(/non-local/);
    expect(() => {
      assertDevDatabase('not a url', 'development');
    }).toThrow(/valid URL/);
  });
});
