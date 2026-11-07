import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenu, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping Postgres menu route test');
}

describe.skipIf(baseUrl === undefined)('menu + quote routes against Postgres', () => {
  let db: Db;
  const locationId = systemIdGen.next();

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_menu');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-menu-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'menu_api',
        name: 'Menu API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const store = new MenuStore(db, systemClock, systemIdGen);
    await store.saveDraft(locationId, placeholderMenu(locationId));
    await store.publish(locationId, { notes: 'test' });
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('resolves the location by slug and serves the published version from the database', async () => {
    const app = buildApp({ config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'menu_api' }), db });
    await app.ready();
    expect(app.locationId).toBe(locationId);

    const menu = await app.inject({ method: 'GET', url: '/v1/menu' });
    expect(menu.statusCode).toBe(200);
    const { menuVersionId, version } = menu.json<{ menuVersionId: string; version: number }>();
    expect(version).toBe(1);

    const quote = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: {
        cart: { lines: [{ itemId: 'soda_2l', variantId: 'regular' }] },
        context: { at: '2026-11-07T19:00:00-08:00', channel: 'COUNTER', fulfillmentType: 'PICKUP' },
      },
    });
    const body = quote.json<{ ok: boolean; menuVersionId: string; totalCents: number }>();
    expect(body.ok).toBe(true);
    expect(body.menuVersionId).toBe(menuVersionId);
    expect(body.totalCents).toBe(349);
    await app.close();
  });

  it('refuses to start when the slug has no location row', async () => {
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'no_such_slug' }),
      db,
    });
    await expect(app.ready()).rejects.toThrow(/no location with slug "no_such_slug"/);
    await app.close();
  });
});
