import { describe, expect, it } from 'vitest';
import {
  assertLocalDev,
  allowedBrowserUrl,
  allowedDriverBrowserUrl,
  allowedAdminBrowserUrl,
  assertDispatchLocation,
} from '../src/live-guard.mjs';

describe('live browser development guard', () => {
  const env = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgres://fixture:fixture@localhost:5432/cassidys_dev',
    HOST: '127.0.0.1',
    PORT: '4000',
  };
  it('requires explicit dev mode and the local development database', () => {
    expect(() => {
      assertLocalDev(env, ['--dev']);
    }).not.toThrow();
    expect(() => {
      assertLocalDev(env, []);
    }).toThrow();
    expect(() => {
      assertLocalDev({ ...env, NODE_ENV: 'production' }, ['--dev']);
    }).toThrow();
    expect(() => {
      assertLocalDev({ ...env, DATABASE_URL: 'postgres://fixture:fixture@localhost:5432/shop' }, [
        '--dev',
      ]);
    }).toThrow();
    expect(() => {
      assertLocalDev(
        { ...env, DATABASE_URL: 'postgres://fixture:fixture@remote.example:5432/cassidys_dev' },
        ['--dev'],
      );
    }).toThrow();
    expect(() => {
      assertLocalDev({ ...env, HOST: 'shop.example' }, ['--dev']);
    }).toThrow();
  });
  it('permits only the fixed local POS/hub origins, including Vite websocket traffic', () => {
    expect(allowedBrowserUrl('http://localhost:5173/v1/customers')).toBe(true);
    expect(allowedBrowserUrl('ws://localhost:5173/')).toBe(true);
    expect(allowedBrowserUrl('http://127.0.0.1:4000/v1/health')).toBe(true);
    for (const url of [
      'https://example.com',
      'http://localhost.example:5173',
      'http://localhost:9999',
      'file:///C:/Users/private',
      'http://localhost@evil.example:5173',
    ])
      expect(allowedBrowserUrl(url)).toBe(false);
  });
});
it('allows the fixed mobile driver origin without widening the POS-only guard or external navigation', () => {
  expect(allowedDriverBrowserUrl('http://localhost:5177/')).toBe(true);
  expect(allowedDriverBrowserUrl('ws://127.0.0.1:5177/')).toBe(true);
  expect(allowedBrowserUrl('http://localhost:5177/')).toBe(false);
  for (const url of [
    'https://www.google.com/maps/dir/',
    'http://remote.test:5177/',
    'http://localhost:5178/',
    'http://user:password@localhost:5177/',
  ])
    expect(allowedDriverBrowserUrl(url)).toBe(false);
});
it('allows only local admin and hub origins for a back-office browser check', () => {
  expect(allowedAdminBrowserUrl('http://localhost:5174/')).toBe(true);
  expect(allowedAdminBrowserUrl('ws://127.0.0.1:5174/')).toBe(true);
  expect(allowedAdminBrowserUrl('http://localhost:4000/v1/health')).toBe(true);
  expect(allowedBrowserUrl('http://localhost:5174/')).toBe(false);
  for (const url of [
    'https://example.com/',
    'http://remote.test:5174/',
    'http://localhost:5173/',
    'http://localhost:5175/',
    'http://user:password@localhost:5174/',
  ])
    expect(allowedAdminBrowserUrl(url)).toBe(false);
});
it('requires the synthetic dispatch manifest, environment and serving hub to agree', () => {
  const manifest = { synthetic: true, slug: 'dev-dispatch-test', locationId: 'synthetic-location' };
  const health = { location: { id: 'synthetic-location' } };
  expect(() => {
    assertDispatchLocation('dev-dispatch-test', manifest, health);
  }).not.toThrow();
  expect(() => {
    assertDispatchLocation('original', manifest, health);
  }).toThrow();
  expect(() => {
    assertDispatchLocation('dev-dispatch-test', { ...manifest, synthetic: false }, health);
  }).toThrow();
  expect(() => {
    assertDispatchLocation('dev-dispatch-test', manifest, { location: { id: 'original' } });
  }).toThrow();
});
