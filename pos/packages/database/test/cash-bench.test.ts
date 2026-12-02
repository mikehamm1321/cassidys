import { expect, it } from 'vitest';
import { assertCashBench } from '../seed/cash-bench';
const env = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/cassidys_dev',
  HOST: '127.0.0.1',
  PORT: '4000',
};
const order = '11111111-1111-4111-8111-111111111111';
it('limits synthetic card accounting seed to an explicit local dev order, never provider commands', () => {
  expect(assertCashBench(env, ['--dev', '--order', order])).toBe(order);
  for (const args of [
    [],
    ['--dev'],
    ['--dev', '--order', '../shop'],
    ['--dev', '--order', order, '--live'],
  ])
    expect(() => assertCashBench(env, args)).toThrow();
  for (const changed of [
    { NODE_ENV: 'production' },
    { DATABASE_URL: 'postgresql://test:test@example.com/cassidys_dev' },
    { DATABASE_URL: 'postgresql://test:test@localhost/shop' },
  ])
    expect(() => assertCashBench({ ...env, ...changed }, ['--dev', '--order', order])).toThrow();
});
