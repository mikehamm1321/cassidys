import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, migrateToLatest, resetAndMigrate, type Db } from '@cassidys/database';
import {
  ensureTestDatabase,
  fakeClock,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { PgIdempotencyStore } from '../src/idempotency';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping Postgres idempotency tests');
}

describe.skipIf(baseUrl === undefined)('PgIdempotencyStore + middleware against Postgres', () => {
  let db: Db;
  let url: string;
  const scope = `test ${Date.now()}`;

  beforeAll(async () => {
    url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: '00000000-0000-7000-8000-00000000a0c1',
        slug: 'loc_test',
        name: 'Idempotency Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('claims once, then reports the existing record, completes and releases', async () => {
    const store = new PgIdempotencyStore(db);
    const expiresAt = new Date(Date.now() + 60_000);
    const first = await store.claim({ scope, key: 'k1', requestHash: 'h', expiresAt });
    expect(first.kind).toBe('claimed');

    const second = await store.claim({ scope, key: 'k1', requestHash: 'h', expiresAt });
    expect(second).toMatchObject({ kind: 'existing', record: { responseStatus: null } });

    // A finished answer is kept longer than the claim (OF-04): completion sets the expiry.
    const kept = new Date(Date.now() + 24 * 60 * 60_000);
    await store.complete(scope, 'k1', 201, { id: 'o1', totalCents: 1999 }, kept);
    const third = await store.claim({ scope, key: 'k1', requestHash: 'h', expiresAt });
    expect(third).toMatchObject({
      kind: 'existing',
      record: { responseStatus: 201, responseBody: { id: 'o1', totalCents: 1999 } },
    });
    expect(third.kind === 'existing' && third.record.expiresAt.getTime()).toBe(kept.getTime());

    await store.release(scope, 'k1');
    const fourth = await store.claim({ scope, key: 'k1', requestHash: 'h', expiresAt });
    expect(fourth.kind).toBe('claimed');
  });

  it('gives exactly one winner to concurrent claims for the same key', async () => {
    const store = new PgIdempotencyStore(db);
    const expiresAt = new Date(Date.now() + 60_000);
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        store.claim({ scope, key: 'race', requestHash: 'h', expiresAt }),
      ),
    );
    expect(results.filter((r) => r.kind === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'existing')).toHaveLength(11);
  });

  it('purges expired rows only', async () => {
    const store = new PgIdempotencyStore(db);
    await store.claim({
      scope,
      key: 'old',
      requestHash: 'h',
      expiresAt: new Date(Date.now() - 1000),
    });
    await store.claim({
      scope,
      key: 'new',
      requestHash: 'h',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const removed = await store.purgeExpired(new Date());
    expect(removed).toBeGreaterThanOrEqual(1);
    const still = await store.claim({ scope, key: 'new', requestHash: 'h', expiresAt: new Date() });
    expect(still.kind).toBe('existing');
  });

  it('replays across a hub restart (two app instances sharing the database)', async () => {
    await migrateToLatest(db);
    const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' });
    const make = () => {
      const app = buildApp({ config, clock: fakeClock(), idGen: new SequenceIdGen(), db });
      let n = 0;
      app.post(
        '/v1/idempotency-probe',
        { config: { public: true, idempotency: { scope } } },
        async (_req, reply) => {
          n++;
          return reply.status(201).send({ orderId: `o-${n}` });
        },
      );
      return app;
    };
    const app1 = make();
    const first = await app1.inject({
      method: 'POST',
      url: '/v1/idempotency-probe',
      payload: { item: 'pizza_cheese' },
      headers: { 'idempotency-key': 'restart-1' },
    });
    expect(first.statusCode).toBe(201);
    await app1.close();

    const app2 = make();
    const replay = await app2.inject({
      method: 'POST',
      url: '/v1/idempotency-probe',
      payload: { item: 'pizza_cheese' },
      headers: { 'idempotency-key': 'restart-1' },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json()).toEqual({ orderId: 'o-1' });
    await app2.close();
  });
});
