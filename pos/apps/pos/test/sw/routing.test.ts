import { describe, expect, it } from 'vitest';
import { chooseStrategy, isApiPath, shellPath, type RequestFacts } from '../../src/sw/routing';

/**
 * Backlog 3: which requests the POS service worker answers, and how. The worker itself only
 * runs in a browser; these rules are all it decides with.
 */
const ORIGIN = 'https://hub.local:4000';
const scope = {
  origin: ORIGIN,
  base: '/pos/',
  precached: new Set([
    '/pos/index.html',
    '/pos/assets/index-abc123.js',
    '/pos/assets/mapbox-gl-def456.js',
    '/pos/icons/icon.svg',
    '/pos/manifest.webmanifest',
  ]),
};
const get = (path: string, extra: Partial<RequestFacts> = {}): RequestFacts => ({
  url: path.startsWith('http') ? path : `${ORIGIN}${path}`,
  method: 'GET',
  mode: 'cors',
  ...extra,
});
const open = (path: string, extra: Partial<RequestFacts> = {}) =>
  get(path, { mode: 'navigate', ...extra });

describe('the POS service worker routing', () => {
  it('opening the POS goes to the hub first, with the saved page behind it', () => {
    for (const path of ['/pos/', '/pos/index.html', '/pos/?link=ABCD-1234', '/pos/orders'])
      expect(chooseStrategy(open(path), scope)).toBe('network-first-shell');
  });

  it('the build files under assets/ come from the saved copy first (their names are their content)', () => {
    expect(chooseStrategy(get('/pos/assets/index-abc123.js'), scope)).toBe('cache-first-asset');
    // A newer build's file, saved by the worker waiting to take over, is found there too.
    expect(chooseStrategy(get('/pos/assets/index-zzz999.js'), scope)).toBe('cache-first-asset');
  });

  it('the icons and the manifest: the hub first, the saved copy when it does not answer', () => {
    expect(chooseStrategy(get('/pos/icons/icon.svg'), scope)).toBe('network-first-file');
    expect(chooseStrategy(get('/pos/manifest.webmanifest'), scope)).toBe('network-first-file');
    // Not saved: not answered.
    expect(chooseStrategy(get('/pos/icons/other.png'), scope)).toBe('network-only');
  });

  it.each([
    '/v1/health',
    '/v1/orders/019a4b2c-0000-7000-8000-000000000001/revise',
    '/v1/realtime',
    '/v1',
  ])('never touches the API or its socket: %s', (path) => {
    expect(isApiPath(new URL(`${ORIGIN}${path}`).pathname)).toBe(true);
    for (const mode of ['cors', 'navigate', 'same-origin', 'websocket'])
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
        expect(chooseStrategy(get(path, { mode, method }), scope)).toBe('network-only');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'post'])(
    'never answers a %s, even for a saved file',
    (method) => {
      for (const path of ['/pos/', '/pos/index.html', '/pos/assets/index-abc123.js'])
        for (const mode of ['navigate', 'cors'])
          expect(chooseStrategy(get(path, { method, mode }), scope)).toBe('network-only');
    },
  );

  it('leaves the other apps on the hub alone', () => {
    for (const path of ['/admin/', '/kds/', '/driver/', '/admin/assets/index-abc123.js', '/'])
      for (const mode of ['navigate', 'cors'])
        expect(chooseStrategy(get(path, { mode }), scope)).toBe('network-only');
    // A path that only starts like the app.
    expect(chooseStrategy(open('/possum/'), scope)).toBe('network-only');
  });

  it('leaves other sites alone (the map)', () => {
    for (const url of [
      'https://api.mapbox.com/styles/v1/mapbox/streets-v12',
      'https://a.tiles.mapbox.com/v4/x/1/2/3.vector.pbf',
      'https://events.mapbox.com/events/v2',
      // The same path on another origin is another site.
      'https://other.local/pos/assets/index-abc123.js',
      'http://hub.local:4000/pos/',
    ])
      expect(chooseStrategy(get(url), scope)).toBe('network-only');
  });

  it('the new-build check (the page fetched with cache: no-store) always goes to the hub', () => {
    // What useNewBuild sends: a script fetch of the app's own page, past every cache.
    expect(chooseStrategy(get('/pos/', { cache: 'no-store' }), scope)).toBe('network-only');
    // Without the cache mode, a script fetch of the page is still never answered from here.
    expect(chooseStrategy(get('/pos/'), scope)).toBe('network-only');
    expect(chooseStrategy(get('/pos/index.html'), scope)).toBe('network-only');
    // Any request that asked to skip caches is passed through, saved file or not.
    for (const cache of ['no-store', 'reload', 'no-cache']) {
      expect(chooseStrategy(open('/pos/', { cache }), scope)).toBe('network-only');
      expect(chooseStrategy(get('/pos/assets/index-abc123.js', { cache }), scope)).toBe(
        'network-only',
      );
    }
    // A normal reload of the page is still network-first (the browser sends `default`).
    expect(chooseStrategy(open('/pos/', { cache: 'default' }), scope)).toBe('network-first-shell');
  });

  it('opening a file of the app by its address is not the page: not answered', () => {
    expect(chooseStrategy(open('/pos/assets/index-abc123.js'), scope)).toBe('network-only');
    expect(chooseStrategy(open('/pos/sw.js'), scope)).toBe('network-only');
  });

  it('a request it cannot read is not answered', () => {
    expect(chooseStrategy({ url: 'not a url', method: 'GET', mode: 'navigate' }, scope)).toBe(
      'network-only',
    );
  });

  it('keeps the saved page under the app base', () => {
    expect(shellPath('/pos/')).toBe('/pos/index.html');
  });
});
