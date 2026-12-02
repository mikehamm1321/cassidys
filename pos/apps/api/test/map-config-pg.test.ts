import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { MapConfigResponseSchema } from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';
import { collection, feature, json, startFakeMapbox, type FakeMapbox } from './helpers/fake-mapbox';

/**
 * Wave 12 (w49, ADR-0016): GET /v1/map-config, and the hub built from its Mapbox settings
 * answering address suggestions through a fake Mapbox on this PC. Synthetic tokens only.
 */
const base = testDatabaseBaseUrl();
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
const SHOP = { latitude: 36.97, longitude: -122.03 };
const PK = 'pk.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN.abcdefghijklmnopqrstuv'; // synthetic test token; secret-scan: allow
const SK = 'sk.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponm.ZYXWVUTSRQPONMLKJIHGFE'; // synthetic test token; secret-scan: allow
const PK2 = 'pk.QRSTUVWXYZabcdefghijklmnopqrstuvwxyzABCD.QRSTUVWXYZabcdefghijkl'; // synthetic test token; secret-scan: allow

/** Everything the hub logs, from the root logger and every per-request child. */
function recordLogs(app: FastifyInstance): () => string {
  const seen: unknown[] = [];
  const watch = (logger: FastifyBaseLogger): FastifyBaseLogger =>
    new Proxy(logger, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if ((LEVELS as readonly (string | symbol)[]).includes(prop))
          return (...args: unknown[]) => {
            seen.push(args);
            return fn.apply(target, args);
          };
        if (prop === 'child')
          return (...args: unknown[]) => watch(fn.apply(target, args) as FastifyBaseLogger);
        return fn.bind(target);
      },
    });
  const realChild = app.log.child.bind(app.log);
  vi.spyOn(app.log, 'child').mockImplementation((...args) => watch(realChild(...args)));
  for (const level of LEVELS) {
    const real: (...args: unknown[]) => void = app.log[level].bind(app.log);
    vi.spyOn(app.log, level).mockImplementation((...args: unknown[]) => {
      seen.push(args);
      real(...args);
    });
  }
  return () => inspect(seen, { depth: 12 });
}

describe.skipIf(!base)('map settings for the terminals, and Mapbox suggestions end to end', () => {
  let db: Db, staff: StaffFixture, fake: FakeMapbox;
  const apps: Record<string, { app: FastifyInstance; logs: () => string }> = {};
  const location = systemIdGen.next();

  const make = async (name: string, env: Record<string, string>) => {
    const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'map_config_api', ...env });
    const app = buildApp({ config, db, outbox: { enabled: false } });
    const logs = recordLogs(app);
    await app.ready();
    apps[name] = { app, logs };
    return app;
  };
  const hub = (name: string): FastifyInstance => {
    const found = apps[name];
    if (!found) throw new Error(`no app ${name}`);
    return found.app;
  };
  const get = (name: string, headers: Record<string, string> = staff.cashier.headers) =>
    hub(name).inject({ method: 'GET', url: '/v1/map-config', headers });
  const allLogs = () =>
    Object.values(apps)
      .map(({ logs }) => logs())
      .join('\n');

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_map_config'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'map_config_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ routeSuggestions: { shop: SHOP } }),
      })
      .execute();
    fake = await startFakeMapbox();
    const publicOnly = await make('public', { MAPBOX_TOKEN: PK });
    staff = await seedStaff(db, publicOnly, location);
    await make('secret', { MAPBOX_TOKEN: SK });
    await make('secretAndPublic', { MAPBOX_TOKEN: SK, MAPBOX_PUBLIC_TOKEN: PK2 });
    await make('none', {});
    await make('live', { MAPBOX_TOKEN: SK, MAPBOX_API_URL: fake.url });
  });
  afterAll(async () => {
    for (const { app } of Object.values(apps)) await app.close();
    await fake.close();
    await db.destroy();
  });
  beforeEach(() => {
    fake.seen.length = 0;
    fake.answer = () => json(200, collection([]));
  });

  it('needs a signed-in staff member on a paired terminal', async () => {
    expect((await get('public', {})).statusCode).toBe(401);
    expect((await get('public', { 'x-device-token': staff.deviceToken })).statusCode).toBe(401);
    const refused = await get('public', {
      authorization: 'Bearer not-a-session',
      'x-device-token': staff.deviceToken,
    });
    expect(refused.statusCode).toBe(401);
    expect(refused.body).not.toContain(PK);
  });

  it('a public MAPBOX_TOKEN is handed out with the shop position, to any staff role', async () => {
    for (const who of ['cashier', 'manager', 'owner'] as const) {
      const response = await get('public', staff[who].headers);
      expect(response.statusCode).toBe(200);
      expect(MapConfigResponseSchema.parse(response.json())).toEqual({
        map: { provider: 'mapbox', publicToken: PK },
        shop: SHOP,
      });
    }
  });

  it('a secret MAPBOX_TOKEN alone gives no map, and is never in the answer', async () => {
    const response = await get('secret');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ map: null, shop: SHOP });
    expect(response.body).not.toContain('sk.');
    expect(JSON.stringify(response.headers)).not.toContain(SK);
  });

  it('a secret token plus MAPBOX_PUBLIC_TOKEN gives the public one', async () => {
    const response = await get('secretAndPublic');
    expect(response.json()).toEqual({ map: { provider: 'mapbox', publicToken: PK2 }, shop: SHOP });
    expect(response.body).not.toContain(SK);
  });

  it('no token at all: no map, the screens use their lists', async () => {
    expect((await get('none')).json()).toEqual({ map: null, shop: SHOP });
  });

  it('end to end: suggestions come from Mapbox (the fake), biased to the shop, never permanent', async () => {
    fake.answer = () =>
      json(
        200,
        collection([
          feature({ name: '742 Synthetic Terrace', latitude: 36.98, longitude: -122.02 }),
          feature({ name: undefined, addressName: '9 Fallback Way', accuracy: undefined }),
          { type: 'Feature', properties: { feature_type: 'address' } },
        ]),
      );
    const response = await hub('live').inject({
      method: 'POST',
      url: '/v1/address-suggestions',
      headers: staff.cashier.headers,
      payload: { text: '742 Synthetic' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'OK',
      suggestions: [
        {
          line1: '742 Synthetic Terrace',
          city: 'Testville',
          region: 'CA',
          postalCode: '95000',
          coordinates: { latitude: 36.98, longitude: -122.02 },
        },
        {
          line1: '9 Fallback Way',
          city: 'Testville',
          region: 'CA',
          postalCode: '95000',
          coordinates: { latitude: 36.9701, longitude: -122.0302 },
        },
      ],
    });
    expect(fake.seen).toHaveLength(1);
    const sent = fake.seen[0]?.query;
    expect(fake.seen[0]?.path).toBe('/search/geocode/v6/forward');
    expect(sent?.get('q')).toBe('742 Synthetic');
    expect(sent?.get('proximity')).toBe('-122.03,36.97');
    expect(sent?.get('access_token')).toBe(SK);
    expect(sent?.has('permanent')).toBe(false);
    expect(response.body).not.toContain(SK);
  });

  it('end to end: Mapbox refusing the token is the plain 503, with nothing private anywhere', async () => {
    fake.answer = () => json(401, { message: 'Invalid Token for 742 Private Lane' });
    const response = await hub('live').inject({
      method: 'POST',
      url: '/v1/address-suggestions',
      headers: staff.cashier.headers,
      payload: { text: '742 Private Lane' },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'ADDRESS_SUGGEST_UNAVAILABLE' } });
    expect(response.body).not.toMatch(/Invalid Token|Private Lane|sk\./);
  });

  it('the hub logs never hold either token (or a typed address)', () => {
    hub('public').log.child({}).warn('recorder probe'); // the recorder sees request-style loggers
    const written = allLogs();
    expect(written).toContain('recorder probe');
    for (const secret of [PK, SK, PK2, 'abcdefghijklmnopqrst', 'ZYXWVUTSRQPONM', 'Private Lane'])
      expect(written, secret).not.toContain(secret);
  });
});
