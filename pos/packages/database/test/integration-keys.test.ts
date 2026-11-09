import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { IntegrationKeyStore } from '../src/integrations/keys';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('integration API keys (M7-T03a)', () => {
  let db: Db, store: IntegrationKeyStore;
  const location = systemIdGen.next();
  const now = new Date('2026-11-09T05:00:00Z');
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_integration_keys'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    store = new IntegrationKeyStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('returns the key once and stores only its hash and a display prefix', async () => {
    const { key, row } = await store.create({
      id: systemIdGen.next(),
      locationId: location,
      name: '  Phone agent ',
      scope: 'ai-orders',
      now,
    });
    expect(key).toMatch(/^cpk_[A-Za-z0-9_-]{43}$/);
    expect(row).toMatchObject({
      name: 'Phone agent',
      scope: 'ai-orders',
      keyPrefix: key.slice(0, 10),
    });
    const stored = await db.selectFrom('integration_keys').selectAll().execute();
    const text = JSON.stringify(stored);
    expect(text).not.toContain(key);
    expect(text).not.toContain(key.slice(10));
    expect(await store.byKey(key)).toMatchObject({ id: row.id, revokedAt: null });
  });

  it('ignores anything that is not a key, and keeps revoked keys on record', async () => {
    const { key, row } = await store.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Old agent',
      scope: 'ai-orders',
      now,
    });
    expect(await store.byKey('')).toBeUndefined();
    expect(await store.byKey(`${key}x`)).toBeUndefined();
    expect(await store.byKey(key.replace('cpk_', 'cpx_'))).toBeUndefined();
    expect(await store.revoke(location, row.id, now)).toBe(true);
    expect(await store.revoke(location, row.id, now)).toBe(false);
    expect((await store.byKey(key))?.revokedAt).toEqual(now);
    await expect(
      sql`DELETE FROM integration_keys WHERE id = ${row.id}`.execute(db),
    ).rejects.toThrow();
    expect((await store.list(location)).map((k) => k.name)).toContain('Old agent');
  });

  it('records use at most once per interval', async () => {
    const { key, row } = await store.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Busy agent',
      scope: 'web-orders',
      now,
    });
    const t1 = new Date('2026-11-09T05:01:00Z');
    await store.touch(row.id, t1, new Date(t1.getTime() - 60_000));
    const t2 = new Date('2026-11-09T05:01:30Z');
    await store.touch(row.id, t2, new Date(t2.getTime() - 60_000));
    expect((await store.byKey(key))?.lastUsedAt).toEqual(t1);
    const t3 = new Date('2026-11-09T05:02:30Z');
    await store.touch(row.id, t3, new Date(t3.getTime() - 60_000));
    expect((await store.byKey(key))?.lastUsedAt).toEqual(t3);
  });

  it('allows only revoking once and recording use; a revoked key never comes back', async () => {
    const { row } = await store.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Guarded agent',
      scope: 'ai-orders',
      now,
    });
    await expect(
      sql`UPDATE integration_keys SET key_hash = ${'1'.repeat(64)} WHERE id = ${row.id}`.execute(
        db,
      ),
    ).rejects.toThrow(/only revoked/);
    await expect(
      sql`UPDATE integration_keys SET scope = 'web-orders' WHERE id = ${row.id}`.execute(db),
    ).rejects.toThrow(/only revoked/);
    expect(await store.revoke(location, row.id, now)).toBe(true);
    await expect(
      sql`UPDATE integration_keys SET revoked_at = NULL WHERE id = ${row.id}`.execute(db),
    ).rejects.toThrow(/stays revoked/);
    // Recording use still works on a revoked row.
    await store.touch(row.id, now, new Date(now.getTime() - 60_000));
  });

  it('refuses malformed rows in the database itself', async () => {
    await expect(
      sql`INSERT INTO integration_keys(id,location_id,name,scope,key_prefix,key_hash,created_at) VALUES(${systemIdGen.next()},${location},'x','admin','cpk_abcdef',${'0'.repeat(64)},now())`.execute(
        db,
      ),
    ).rejects.toThrow();
    await expect(
      sql`INSERT INTO integration_keys(id,location_id,name,scope,key_prefix,key_hash,created_at) VALUES(${systemIdGen.next()},${location},'x','ai-orders','cpk_abcdef','not-a-hash',now())`.execute(
        db,
      ),
    ).rejects.toThrow();
  });
});
