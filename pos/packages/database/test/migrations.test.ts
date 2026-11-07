import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { assertDevDatabase, createDb, type Db } from '../src/db';
import { migrateToLatest, migrationStatus, resetAndMigrate } from '../src/migrate';

/**
 * Integration tests against a real PostgreSQL. They run wherever DATABASE_URL
 * is set (CI's service container, a dev machine with Docker or native Postgres)
 * and are skipped, loudly, elsewhere.
 */
// Locally the tests need their own database (they drop and recreate the schema).
// CI's DATABASE_URL points at a throwaway database, so CI may use it directly.
const url =
  process.env['TEST_DATABASE_URL'] ??
  (process.env['CI'] !== undefined ? process.env['DATABASE_URL'] : undefined);
const hasDb = url !== undefined && url !== '';
if (!hasDb) {
  console.warn('[database] TEST_DATABASE_URL not set: skipping migration integration tests');
}

describe.skipIf(!hasDb)('foundation migration', () => {
  let db: Db;
  const locationId = systemIdGen.next();

  beforeAll(async () => {
    assertDevDatabase(url ?? '', process.env['NODE_ENV']);
    db = createDb({ connectionString: url ?? '', max: 2, applicationName: 'cassidys-test' });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('applies all migrations and reports them as executed', async () => {
    const status = await migrationStatus(db);
    expect(status.length).toBeGreaterThan(0);
    expect(status.every((m) => m.executedAt !== undefined)).toBe(true);
    const again = await migrateToLatest(db);
    expect(again.applied).toEqual([]);
  });

  it('creates the five foundation tables', async () => {
    const tables = await db.introspection.getTables();
    const names = tables.map((t) => t.name).sort();
    for (const t of ['locations', 'devices', 'audit_logs', 'idempotency_keys', 'outbox_events']) {
      expect(names).toContain(t);
    }
  });

  it('stores a location and a device', async () => {
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'test',
        name: 'Test Store',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const deviceId = systemIdGen.next();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Front 1',
        token_hash: null,
      })
      .execute();
    const row = await db
      .selectFrom('devices')
      .select(['kind', 'name'])
      .where('id', '=', deviceId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ kind: 'TERMINAL', name: 'Front 1' });

    await expect(
      db
        .insertInto('devices')
        .values({
          id: systemIdGen.next(),
          location_id: locationId,
          kind: 'TOASTER' as 'KDS',
          name: 'x',
          token_hash: null,
        })
        .execute(),
    ).rejects.toThrow(/check constraint|violates/);
  });

  it('audit_logs is append-only', async () => {
    const id = systemIdGen.next();
    await db
      .insertInto('audit_logs')
      .values({
        id,
        location_id: locationId,
        actor_employee_id: null,
        device_id: null,
        action: 'NO_SALE',
        target_type: 'drawer',
        target_id: 'd1',
        reason: 'test',
        details: JSON.stringify({ amountCents: 0 }),
        request_id: null,
      })
      .execute();
    await expect(
      db.updateTable('audit_logs').set({ reason: 'edited' }).where('id', '=', id).execute(),
    ).rejects.toThrow(/append-only/);
    await expect(db.deleteFrom('audit_logs').where('id', '=', id).execute()).rejects.toThrow(
      /append-only/,
    );
  });

  it('idempotency keys are unique per scope', async () => {
    const values = {
      scope: 'POST /v1/orders',
      key: 'k1',
      request_hash: 'h1',
      response_status: 201,
      response_body: JSON.stringify({ ok: true }),
      expires_at: new Date(Date.now() + 60_000),
    };
    await db.insertInto('idempotency_keys').values(values).execute();
    await expect(db.insertInto('idempotency_keys').values(values).execute()).rejects.toThrow(
      /duplicate key|unique/,
    );
    // Same key in another scope is a different record.
    await db
      .insertInto('idempotency_keys')
      .values({ ...values, scope: 'POST /v1/refunds' })
      .execute();
  });

  it('outbox pending index matches the worker query shape', async () => {
    await db
      .insertInto('outbox_events')
      .values({
        id: systemIdGen.next(),
        location_id: locationId,
        topic: 'orders.test',
        event_type: 'OrderSubmitted',
        payload: JSON.stringify({ orderId: 'o1' }),
        last_error: null,
        locked_by: null,
        locked_at: null,
        published_at: null,
        dead_at: null,
      })
      .execute();
    const pending = await db
      .selectFrom('outbox_events')
      .select(({ fn }) => fn.countAll<number>().as('n'))
      .where('published_at', 'is', null)
      .where('dead_at', 'is', null)
      .where('available_at', '<=', sql<Date>`now()`)
      .executeTakeFirstOrThrow();
    expect(pending.n).toBe(1);
  });
});
