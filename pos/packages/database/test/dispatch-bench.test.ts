import { expect, it } from 'vitest';
import { assertDispatchBench } from '../seed/dispatch-bench';
const env = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/cassidys_dev',
  HOST: '127.0.0.1',
  PORT: '4000',
};
it('permits only explicit development bench setup in the loopback development database', () => {
  expect(() => {
    assertDispatchBench(env, ['--dev']);
  }).not.toThrow();
  for (const changed of [
    { NODE_ENV: 'production' },
    { DATABASE_URL: 'postgresql://test:test@example.com/cassidys_dev' },
    { DATABASE_URL: 'postgresql://test:test@localhost/shop' },
    { HOST: '0.0.0.0' },
    { PORT: '4001' },
  ])
    expect(() => {
      assertDispatchBench({ ...env, ...changed }, ['--dev']);
    }).toThrow();
  expect(() => {
    assertDispatchBench(env, []);
  }).toThrow();
  expect(() => {
    assertDispatchBench(env, ['--dev', '--reset']);
  }).toThrow();
});
