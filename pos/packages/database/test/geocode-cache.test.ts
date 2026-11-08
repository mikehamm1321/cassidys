import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { addressCacheKey, systemIdGen } from '@cassidys/domain';
import type { CachedGeocode } from '@cassidys/contracts';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { PgGeocodeCache } from '../src/customers/geocode-cache';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('durable geocode cache', () => {
  let db: Db, url: string;
  const location = systemIdGen.next(),
    other = systemIdGen.next();
  const key = addressCacheKey({
    line1: '100 Synthetic Street',
    line2: 'Apt 2',
    city: 'Testville',
    region: 'CA',
    postalCode: '95000',
    country: 'US',
  });
  const record: CachedGeocode = {
    provider: 'synthetic',
    storage: 'PERMANENT_ALLOWED',
    lookedUpAt: '2026-11-08T08:00:00.000Z',
    freshUntil: '2026-11-08T09:00:00.000Z',
    result: {
      kind: 'MATCH',
      coordinates: { latitude: 36.9, longitude: -121.7 },
      precision: 'ROOFTOP',
    },
  };
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_geocode_cache');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, other])
      await sql`insert into locations(id,slug,name,timezone,business_day_cutoff,currency,settings) values(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('persists across connections, scopes by location, and stores only a hash of the address', async () => {
    await new PgGeocodeCache(db, location).put(key, record);
    const restarted = createDb({ connectionString: url });
    try {
      expect(await new PgGeocodeCache(restarted, location).get(key)).toEqual(record);
    } finally {
      await restarted.destroy();
    }
    expect(await new PgGeocodeCache(db, other).get(key)).toBeUndefined();
    const row = await db.selectFrom('geocode_cache').selectAll().executeTakeFirstOrThrow();
    expect(row.address_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row)).not.toContain('Synthetic Street');
  });
  it('retains the newest observation when an older lookup finishes late', async () => {
    const cache = new PgGeocodeCache(db, location);
    const newer: CachedGeocode = {
      ...record,
      lookedUpAt: '2026-11-08T08:10:00.000Z',
      result: { kind: 'NO_MATCH' },
    };
    await cache.put(key, newer);
    await cache.put(key, record);
    expect(await cache.get(key)).toEqual(newer);
  });
  it('refuses malformed or temporary-provider data before storing any coordinates', async () => {
    const cache = new PgGeocodeCache(db, location);
    await expect(
      cache.put(key, { ...record, storage: 'TEMPORARY' } as unknown as CachedGeocode),
    ).rejects.toThrow();
    await expect(
      cache.put(key, {
        ...record,
        result: {
          kind: 'MATCH',
          precision: 'ROOFTOP',
          coordinates: { latitude: 100, longitude: 0 },
        },
      }),
    ).rejects.toThrow();
    expect((await cache.get(key))?.result.kind).toBe('NO_MATCH');
  });
});
