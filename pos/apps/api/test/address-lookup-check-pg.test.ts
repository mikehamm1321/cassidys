import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createDb,
  MenuStore,
  resetAndMigrate,
  SupportIncidentStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen, type Geocoder } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { DELIVERY_LOOKUP_CHECK_ID } from '../src/customers/address-lookup';

/**
 * N-9 (review A2): a hub whose published delivery area needs stored positions, and that has
 * no stored lookup, says so at start-up: one warning line in its log and an incident in the
 * back office's Support list, cleared on a later start once lookups work.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('start-up address lookup check', () => {
  let db: Db;
  const locationId = systemIdGen.next();
  const clock = fakeClock('2026-11-24T08:00:00.000Z');
  const geocoder: Geocoder = {
    name: 'synthetic',
    storage: 'PERMANENT_ALLOWED',
    freshForSeconds: 60,
    locate: vi.fn(),
  };
  const start = async (deps: { geocoder?: Geocoder }) => {
    const app: FastifyInstance = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'lookup_check' }),
      db,
      clock,
      outbox: { enabled: false },
      addressLookupCheck: true,
      ...deps,
    });
    const warn = vi.spyOn(app.log, 'warn');
    await app.ready();
    const lines = warn.mock.calls.map((call) => String(call[0]));
    await app.close();
    return lines;
  };
  const incidents = async () =>
    (await new SupportIncidentStore(db, systemIdGen).list(locationId, 'all')).incidents.filter(
      (incident) => incident.kind === DELIVERY_LOOKUP_CHECK_ID,
    );
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_lookup_check'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'lookup_check',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    // The placeholder menu's delivery area is two circles: it needs stored positions.
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('warns once in the log and opens a Support incident, then clears it when fixed', async () => {
    const lines = await start({});
    const delivery = lines.filter((line) => line.startsWith('Delivery orders will be refused'));
    expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatch(/no Mapbox key \(MAPBOX_TOKEN\)/);
    let found = await incidents();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      source: 'MONITOR',
      severity: 'warning',
      status: 'OPEN',
      detail: delivery[0],
    });

    // A later start with stored lookups working: no warning, the incident cleared by itself.
    const again = await start({ geocoder });
    expect(again.filter((line) => line.startsWith('Delivery orders'))).toEqual([]);
    found = await incidents();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ status: 'RESOLVED', resolvedBy: null });
    expect(geocoder.locate).not.toHaveBeenCalled();
  });
});
