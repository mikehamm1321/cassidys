import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeocodingAddress } from '@cassidys/contracts';
import { ConfigError, loadConfig } from '../src/config';
import { addressLookupFor } from '../src/customers/address-lookup';
import { MapboxUnavailable, mapboxGeocoder, mapboxSuggester } from '../src/customers/mapbox';
import {
  collection,
  feature,
  json,
  startFakeMapbox,
  type FakeMapbox,
  type SeenRequest,
} from './helpers/fake-mapbox';

/**
 * Wave 12 (w49, ADR-0016): the Mapbox Geocoding v6 adapter, against a fake Mapbox on this PC
 * (a real HTTP server on port 0). Every token and address here is synthetic; nothing reaches
 * Mapbox.
 */
const PK = 'pk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // synthetic test token; secret-scan: allow
const SK = 'sk.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponm.ZYXWVUTSRQPONMLKJIHGFE'; // synthetic test token; secret-scan: allow
const PK2 = 'pk.QRSTUVWXYZabcdefghijklmnopqrstuvwxyzABCD.QRSTUVWXYZabcdefghijkl'; // synthetic test token; secret-scan: allow
const FIXED_MESSAGE = 'The address lookup service did not answer';

const ADDRESS: GeocodingAddress = {
  line1: '742 Synthetic Terrace',
  line2: 'Unit 9Q',
  city: 'Testville',
  region: 'CA',
  postalCode: '95000',
  country: 'US',
};
const SHOP = { latitude: 36.97, longitude: -122.03 };

let fake: FakeMapbox;
beforeAll(async () => {
  fake = await startFakeMapbox();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.seen.length = 0;
  fake.answer = () => json(200, collection([]));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const suggester = (token = PK) => mapboxSuggester({ token, baseUrl: fake.url });
const geocoder = (token = PK) => mapboxGeocoder({ token, baseUrl: fake.url });
const signal = () => new AbortController().signal;
const query = (text: string, near?: { latitude: number; longitude: number }) => ({
  text,
  ...(near ? { near } : {}),
  country: 'US',
  limit: 5,
});
const only = (): SeenRequest => {
  expect(fake.seen).toHaveLength(1);
  const [first] = fake.seen;
  if (!first) throw new Error('the fake saw no request');
  return first;
};
const params = (seen: SeenRequest) => Object.fromEntries(seen.query.entries());

/** Everything about a failure: what a log line, a reply or a crash report could show. */
async function failure(run: () => Promise<unknown>): Promise<Error> {
  const caught = await run().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(MapboxUnavailable);
  const error = caught as Error;
  expect(error.message).toBe(FIXED_MESSAGE);
  expect(error.cause).toBeUndefined();
  return error;
}
function expectNothingPrivate(text: string) {
  for (const secret of [
    PK,
    SK,
    // Any piece of a token (stack line numbers make short digits useless as probes).
    'abcdefghijklmnopqrst',
    'ZYXWVUTSRQPONM',
    'access_token',
    'geocode/v6',
    fake.url,
    '127.0.0.1',
    'Synthetic',
    'Terrace',
    'Testville',
    'Invalid Token',
    'provider says',
  ])
    expect(text, secret).not.toContain(secret);
}

describe('suggestions: the request Mapbox receives', () => {
  it('asks the v6 forward endpoint with the typed text, the shop bias and never permanent', async () => {
    await suggester().suggest(query('742 Synthetic', SHOP), signal());
    const seen = only();
    expect(seen.method).toBe('GET');
    expect(seen.path).toBe('/search/geocode/v6/forward');
    expect(params(seen)).toEqual({
      q: '742 Synthetic',
      autocomplete: 'true',
      country: 'us',
      types: 'address',
      limit: '5',
      language: 'en',
      proximity: '-122.03,36.97',
      access_token: PK,
    });
    expect(seen.query.has('permanent')).toBe(false);
  });

  it('sends no proximity when the hub does not know where the shop is', async () => {
    await suggester().suggest(query('742 Synthetic'), signal());
    const sent = params(only());
    expect(sent).not.toHaveProperty('proximity');
    expect(sent).not.toHaveProperty('permanent');
  });

  it('turns semicolons into spaces and keeps at most 20 words and 256 characters', async () => {
    await suggester().suggest(query('742;Synthetic; Terrace'), signal());
    expect(fake.seen[0]?.query.get('q')).toBe('742 Synthetic Terrace');

    const words = Array.from({ length: 25 }, (_, i) => `w${String(i)}`).join(' ');
    await suggester().suggest(query(words), signal());
    expect(fake.seen[1]?.query.get('q')?.split(' ')).toHaveLength(20);
    expect(fake.seen[1]?.query.get('q')?.startsWith('w0 w1 ')).toBe(true);

    const long = Array.from({ length: 10 }, () => 'x'.repeat(30)).join(' ');
    await suggester().suggest(query(long), signal());
    const sent = fake.seen[2]?.query.get('q') ?? '';
    expect(sent.length).toBeLessThanOrEqual(256);
    expect(sent.length).toBeGreaterThan(200);
    expect(sent).not.toContain(';');
  });

  it('caps the limit at Mapbox maximum of 10', async () => {
    await suggester().suggest({ ...query('742 Synthetic'), limit: 50 }, signal());
    expect(fake.seen[0]?.query.get('limit')).toBe('10');
  });
});

describe('suggestions: what the hub gets back', () => {
  it('maps each feature to a street line, city, state, ZIP and position', async () => {
    fake.answer = () =>
      json(
        200,
        collection([
          feature({ name: '742 Synthetic Terrace', latitude: 36.98, longitude: -122.02 }),
          // No name of its own: the address context carries the street line.
          feature({ name: undefined, addressName: '9 Fallback Way', place: 'Otherton' }),
          // No street line at all: dropped.
          {
            ...(feature({ name: undefined }) as Record<string, unknown>),
            properties: { feature_type: 'address', context: { place: { name: 'Testville' } } },
          },
          { type: 'Feature', properties: { name: '   ' } },
        ]),
      );
    const raw = await suggester().suggest(query('742 Synthetic'), signal());
    expect(raw).toEqual([
      {
        line1: '742 Synthetic Terrace',
        city: 'Testville',
        region: 'CA',
        postalCode: '95000',
        coordinates: { latitude: 36.98, longitude: -122.02 },
      },
      {
        line1: '9 Fallback Way',
        city: 'Otherton',
        region: 'CA',
        postalCode: '95000',
        coordinates: { latitude: 36.9701, longitude: -122.0302 },
      },
    ]);
  });

  it('keeps a street with a missing or broken position, without the position', async () => {
    const broken = feature() as { properties: Record<string, unknown> };
    broken.properties['coordinates'] = { latitude: 'north', longitude: null };
    const missing = feature() as { properties: Record<string, unknown> };
    delete missing.properties['coordinates'];
    delete (missing.properties['context'] as Record<string, unknown>)['postcode'];
    fake.answer = () => json(200, collection([broken, missing]));
    const raw = await suggester().suggest(query('742 Synthetic'), signal());
    expect(raw).toEqual([
      { line1: '100 Synthetic Street', city: 'Testville', region: 'CA', postalCode: '95000' },
      { line1: '100 Synthetic Street', city: 'Testville', region: 'CA', postalCode: '' },
    ]);
  });

  it('passes the hub abort signal through to the request', async () => {
    fake.answer = () => 'hang';
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 50);
    const error = await failure(() =>
      suggester().suggest(query('742 Synthetic', SHOP), controller.signal),
    );
    expectNothingPrivate(inspect(error));
    expectNothingPrivate(String(error.stack));
  });
});

describe('stored lookup: the request Mapbox receives', () => {
  it('declares itself permanent, named mapbox, fresh for a year', () => {
    const g = geocoder();
    expect(g.name).toBe('mapbox');
    expect(g.storage).toBe('PERMANENT_ALLOWED');
    expect(g.freshForSeconds).toBe(31_536_000);
  });

  it('sends the structured address with permanent=true, and never the unit', async () => {
    fake.answer = () => json(200, collection([feature()]));
    await geocoder().locate(ADDRESS, signal());
    const seen = only();
    expect(seen.method).toBe('GET');
    expect(seen.path).toBe('/search/geocode/v6/forward');
    expect(params(seen)).toEqual({
      address_line1: '742 Synthetic Terrace',
      place: 'Testville',
      region: 'CA',
      postcode: '95000',
      country: 'us',
      autocomplete: 'false',
      types: 'address',
      limit: '1',
      permanent: 'true',
      access_token: PK,
    });
    expect(decodeURIComponent(seen.raw)).not.toContain('9Q');
    expect(decodeURIComponent(seen.raw)).not.toContain('Unit');
  });

  it('can only send address parts: a name or phone on the object goes nowhere', async () => {
    const withExtras = {
      ...ADDRESS,
      name: 'Synthetic Private Person',
      phone: '+18315550100',
      instructions: 'gate code 4321',
    } as GeocodingAddress;
    await geocoder().locate(withExtras, signal());
    const raw = decodeURIComponent(only().raw.replaceAll('+', ' '));
    for (const text of ['Private Person', '8315550100', 'gate code', '4321'])
      expect(raw, text).not.toContain(text);
  });
});

describe('stored lookup: what Mapbox says, as the hub reads it', () => {
  const position = { latitude: 36.9701, longitude: -122.0302 };
  it.each([
    ['exact', 'rooftop', { kind: 'MATCH', coordinates: position, precision: 'ROOFTOP' }],
    ['high', 'rooftop', { kind: 'MATCH', coordinates: position, precision: 'ROOFTOP' }],
    ['exact', 'parcel', { kind: 'MATCH', coordinates: position, precision: 'ROOFTOP' }],
    ['high', 'point', { kind: 'MATCH', coordinates: position, precision: 'ROOFTOP' }],
    ['exact', 'interpolated', { kind: 'MATCH', coordinates: position, precision: 'STREET' }],
    ['high', 'intersection', { kind: 'MATCH', coordinates: position, precision: 'STREET' }],
    ['exact', 'approximate', { kind: 'MATCH', coordinates: position, precision: 'STREET' }],
    ['high', undefined, { kind: 'MATCH', coordinates: position, precision: 'STREET' }],
    ['medium', 'rooftop', { kind: 'AMBIGUOUS' }],
    ['low', 'rooftop', { kind: 'NO_MATCH' }],
  ] as const)('confidence %s, accuracy %s', async (confidence, accuracy, expected) => {
    fake.answer = () => json(200, collection([feature({ confidence, accuracy })]));
    expect(await geocoder().locate(ADDRESS, signal())).toEqual(expected);
  });

  it('no feature is NO_MATCH', async () => {
    fake.answer = () => json(200, collection([]));
    expect(await geocoder().locate(ADDRESS, signal())).toEqual({ kind: 'NO_MATCH' });
  });

  it('a feature that is not an address (a street, a town) is NO_MATCH', async () => {
    for (const featureType of ['street', 'place', 'postcode']) {
      fake.answer = () => json(200, collection([feature({ featureType })]));
      expect(await geocoder().locate(ADDRESS, signal()), featureType).toEqual({
        kind: 'NO_MATCH',
      });
    }
  });

  it('an address without a confidence is never a match', async () => {
    fake.answer = () => json(200, collection([feature({ confidence: undefined })]));
    expect(await geocoder().locate(ADDRESS, signal())).toEqual({ kind: 'AMBIGUOUS' });
  });

  it('a match without a readable position is a failure, not a match', async () => {
    const broken = feature() as { properties: Record<string, unknown> };
    broken.properties['coordinates'] = { latitude: 123, longitude: -122, accuracy: 'rooftop' };
    fake.answer = () => json(200, collection([broken]));
    await failure(() => geocoder().locate(ADDRESS, signal()));
  });
});

describe('every failure is one fixed error with nothing private in it', () => {
  const answers: [string, () => FakeMapbox['answer']][] = [
    ['401', () => () => json(401, { message: 'Invalid Token', provider_says: PK })],
    ['403', () => () => json(403, { message: 'provider says forbidden for 742 Synthetic' })],
    ['422', () => () => json(422, { message: 'provider says bad q 742 Synthetic Terrace' })],
    ['429', () => () => json(429, { message: 'provider says slow down' })],
    [
      '500',
      () => () => ({
        status: 500,
        body: 'provider says internal error',
        contentType: 'text/plain',
      }),
    ],
    ['invalid JSON', () => () => ({ status: 200, body: '{"type":"FeatureCollection", "feat' })],
    ['an array', () => () => json(200, [])],
    ['not GeoJSON', () => () => json(200, { message: 'provider says hello' })],
    ['features not a list', () => () => json(200, { type: 'FeatureCollection', features: {} })],
    ['a single Feature', () => () => json(200, feature())],
  ];

  it.each(answers)('%s, for suggestions and for the stored lookup', async (_name, make) => {
    const consoleCalls: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args);
      });
    fake.answer = make();
    const one = await failure(() => suggester().suggest(query('742 Synthetic', SHOP), signal()));
    const two = await failure(() => geocoder().locate(ADDRESS, signal()));
    for (const error of [one, two]) {
      expectNothingPrivate(inspect(error, { depth: 10 }));
      expectNothingPrivate(String(error.stack));
      expectNothingPrivate(JSON.stringify(error));
    }
    expectNothingPrivate(inspect(consoleCalls, { depth: 10 }));
  });

  it('a hung server: the stored lookup is aborted by the hub signal', async () => {
    fake.answer = () => 'hang';
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 50);
    const error = await failure(() => geocoder().locate(ADDRESS, controller.signal));
    expectNothingPrivate(inspect(error));
  });

  it('nobody listening (a network failure)', async () => {
    const gone = await startFakeMapbox();
    const url = gone.url;
    await gone.close();
    const error = await failure(() =>
      mapboxSuggester({ token: PK, baseUrl: url }).suggest(query('742 Synthetic'), signal()),
    );
    expectNothingPrivate(inspect(error, { depth: 10 }));
    expect(inspect(error)).not.toContain(url);
  });

  it('a redirect is not followed (it would carry the token elsewhere)', async () => {
    fake.answer = () => ({ status: 302, body: '' });
    await failure(() => suggester().suggest(query('742 Synthetic'), signal()));
    expect(fake.seen).toHaveLength(1);
  });

  it('a provider object shows no token when logged', () => {
    for (const provider of [suggester(SK), geocoder(SK)]) {
      expect(inspect(provider, { depth: 10, showHidden: true })).not.toContain(SK);
      expect(JSON.stringify(provider)).not.toContain(SK);
    }
  });
});

// ------------------------------------------------------------------------------------------
// Settings (config.ts) and which lookups a hub gets from them (address-lookup.ts).

function problems(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

describe('Mapbox settings', () => {
  it('nothing set: no lookups, no map, stored lookups off', () => {
    const config = loadConfig({ NODE_ENV: 'development' });
    expect(config.MAPBOX_STORED_LOOKUPS).toBe('off');
    expect(addressLookupFor(config)).toEqual({
      suggester: undefined,
      geocoder: undefined,
      mapToken: undefined,
    });
  });

  it('a token gives suggestions and the map; stored lookups stay off until turned on', () => {
    for (const NODE_ENV of ['development', 'production'] as const) {
      const lookup = addressLookupFor(loadConfig({ NODE_ENV, MAPBOX_TOKEN: PK }));
      expect(lookup.suggester?.name).toBe('mapbox');
      expect(lookup.geocoder).toBeUndefined();
      expect(lookup.mapToken).toBe(PK);
      const on = addressLookupFor(
        loadConfig({ NODE_ENV, MAPBOX_TOKEN: PK, MAPBOX_STORED_LOOKUPS: 'on' }),
      );
      expect(on.geocoder?.name).toBe('mapbox');
      expect(on.geocoder?.storage).toBe('PERMANENT_ALLOWED');
    }
  });

  it('a secret token is never the map token; the public one is used when set', () => {
    const secret = addressLookupFor(loadConfig({ NODE_ENV: 'development', MAPBOX_TOKEN: SK }));
    expect(secret.suggester).toBeDefined();
    expect(secret.mapToken).toBeUndefined();
    const both = addressLookupFor(
      loadConfig({ NODE_ENV: 'development', MAPBOX_TOKEN: SK, MAPBOX_PUBLIC_TOKEN: PK2 }),
    );
    expect(both.mapToken).toBe(PK2);
    // The public token wins over a pk. MAPBOX_TOKEN too.
    const twoPublic = addressLookupFor(
      loadConfig({ NODE_ENV: 'development', MAPBOX_TOKEN: PK, MAPBOX_PUBLIC_TOKEN: PK2 }),
    );
    expect(twoPublic.mapToken).toBe(PK2);
    // A public token alone is a map without lookups.
    const mapOnly = addressLookupFor(
      loadConfig({ NODE_ENV: 'development', MAPBOX_PUBLIC_TOKEN: PK2 }),
    );
    expect(mapOnly).toEqual({ suggester: undefined, geocoder: undefined, mapToken: PK2 });
  });

  it('even with the checks bypassed, a secret token is never handed out for the map', () => {
    const config = loadConfig({ NODE_ENV: 'development' });
    expect(
      addressLookupFor({ ...config, MAPBOX_TOKEN: SK, MAPBOX_PUBLIC_TOKEN: SK }).mapToken,
    ).toBeUndefined();
  });

  it('in tests, a token without MAPBOX_API_URL builds no provider, so no run reaches Mapbox', () => {
    const lookup = addressLookupFor(
      loadConfig({ NODE_ENV: 'test', MAPBOX_TOKEN: PK, MAPBOX_STORED_LOOKUPS: 'on' }),
    );
    expect(lookup.suggester).toBeUndefined();
    expect(lookup.geocoder).toBeUndefined();
    expect(lookup.mapToken).toBe(PK);
  });

  it('in tests, MAPBOX_API_URL points both lookups at the fake', async () => {
    const lookup = addressLookupFor(
      loadConfig({
        NODE_ENV: 'test',
        MAPBOX_TOKEN: PK,
        MAPBOX_STORED_LOOKUPS: 'on',
        MAPBOX_API_URL: fake.url,
      }),
    );
    await lookup.suggester?.suggest(query('742 Synthetic'), signal());
    fake.answer = () => json(200, collection([feature()]));
    await lookup.geocoder?.locate(ADDRESS, signal());
    expect(fake.seen.map((s) => s.query.get('permanent'))).toEqual([null, 'true']);
  });

  it('refuses a malformed token, naming the setting and never echoing the value', () => {
    const cases: Record<string, string>[] = [
      { MAPBOX_TOKEN: 'not-a-token-value-1234' }, // synthetic; secret-scan: allow
      { MAPBOX_TOKEN: 'tk.abcdefghijklmnopqrstuvwxyz.abcdefghij' }, // synthetic; secret-scan: allow
      { MAPBOX_TOKEN: `${PK} ` },
      { MAPBOX_PUBLIC_TOKEN: SK },
      { MAPBOX_PUBLIC_TOKEN: 'pk.short.x' }, // synthetic; secret-scan: allow
      { MAPBOX_STORED_LOOKUPS: 'yes' },
      { MAPBOX_API_URL: 'not a url at all' },
    ];
    for (const env of cases) {
      const found = problems({ NODE_ENV: 'development', ...env });
      const [entry] = Object.entries(env);
      if (!entry) throw new Error('a case without a setting');
      const [key, value] = entry;
      expect(found.length, key).toBeGreaterThanOrEqual(1);
      for (const problem of found) expect(problem.startsWith(`${key}:`), problem).toBe(true);
      expect(found.join('\n')).not.toContain(value.trim());
      expect(found.join('\n')).not.toContain('abcdefghij');
    }
  });

  it('stored lookups on need MAPBOX_TOKEN (a public map token is not enough)', () => {
    expect(problems({ MAPBOX_STORED_LOOKUPS: 'on' })).toEqual([
      'MAPBOX_STORED_LOOKUPS: on needs MAPBOX_TOKEN',
    ]);
    expect(problems({ MAPBOX_STORED_LOOKUPS: 'on', MAPBOX_PUBLIC_TOKEN: PK2 })).toHaveLength(1);
    expect(problems({ MAPBOX_STORED_LOOKUPS: 'on', MAPBOX_TOKEN: SK })).toEqual([]);
  });

  it('MAPBOX_API_URL carries the token: https, or http only to this PC', () => {
    expect(problems({ MAPBOX_API_URL: 'http://geocoder.example.test' })).toEqual([
      'MAPBOX_API_URL: must be https:// (http:// only for localhost)',
    ]);
    expect(problems({ MAPBOX_API_URL: 'https://geocoder.example.test' })).toEqual([]);
    expect(problems({ MAPBOX_API_URL: 'http://127.0.0.1:9' })).toEqual([]);
    expect(problems({ MAPBOX_API_URL: 'http://localhost:9/' })).toEqual([]);
  });
});
