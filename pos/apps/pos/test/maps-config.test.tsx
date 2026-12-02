import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fetchMapConfig, useMapConfig } from '../src/api/maps';
import { FAKE_TOKEN } from './maps-fake';

const SECRET = 'sk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // secret-scan: allow synthetic test token
const SHOP = { latitude: 36.9, longitude: -121.8 };
let answer: () => Promise<Response>;
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

beforeEach(() => {
  answer = () => ok({ map: { provider: 'mapbox', publicToken: FAKE_TOKEN }, shop: SHOP });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => answer()),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function Probe() {
  const config = useMapConfig();
  return (
    <p>
      {config === undefined
        ? 'asking'
        : config.map
          ? `map from ${config.map.provider}`
          : `no map${config.shop ? ' but a shop' : ''}`}
    </p>
  );
}
function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it('asks GET /v1/map-config and parses it with the contract', async () => {
  await expect(fetchMapConfig()).resolves.toEqual({
    map: { provider: 'mapbox', publicToken: FAKE_TOKEN },
    shop: SHOP,
  });
  expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/v1/map-config');
  expect(vi.mocked(fetch).mock.calls[0]?.[1]?.method).toBe('GET');
});

it('refuses a secret token outright', async () => {
  answer = () => ok({ map: { provider: 'mapbox', publicToken: SECRET }, shop: SHOP });
  await expect(fetchMapConfig()).rejects.toThrow();
  render(wrap(<Probe />));
  expect(await screen.findByText('no map')).toBeTruthy();
});

it.each([
  ['a hub error', () => Promise.resolve(new Response('{}', { status: 500 }))],
  ['no network', () => Promise.reject(new TypeError('offline'))],
  ['a body in another shape', () => ok({ map: 'yes' })],
])('treats %s as no map, without an error', async (_name, failure) => {
  answer = failure;
  render(wrap(<Probe />));
  expect(await screen.findByText('no map')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the answer: two screens share one request', async () => {
  render(
    wrap(
      <>
        <Probe />
        <Probe />
      </>,
    ),
  );
  expect(await screen.findAllByText('map from mapbox')).toHaveLength(2);
  expect(fetch).toHaveBeenCalledOnce();
});

it('reports a hub with no token but a shop position as no map', async () => {
  answer = () => ok({ map: null, shop: SHOP });
  render(wrap(<Probe />));
  expect(await screen.findByText('no map but a shop')).toBeTruthy();
});

it('works outside the app provider too', async () => {
  render(<Probe />);
  expect(await screen.findByText('map from mapbox')).toBeTruthy();
});
