import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import {
  ensureTestDatabase,
  fakeClock,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { PgIdempotencyStore, requestFingerprint } from '../src/idempotency';

/**
 * Wave 24 review: taking over a lapsed claim was "release, then claim" in two statements, so
 * two retries arriving together could both run the handler, and a slow request's release
 * could delete a newer request's fresh claim.
 */
const baseUrl = testDatabaseBaseUrl();
describe.skipIf(baseUrl === undefined)('idempotency takeover of a lapsed claim (Postgres)', () => {
  let db: Db;
  const scope = 'reclaim-test';
  const at = (iso: string) => new Date(iso);

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_idem_reclaim');
    db = createDb({ connectionString: url, max: 6, applicationName: 'cassidys-api-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: '00000000-0000-7000-8000-00000000a0c2',
        slug: 'loc_reclaim',
        name: 'Reclaim Test',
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

  it('gives a lapsed claim to exactly one of many concurrent takeovers', async () => {
    const store = new PgIdempotencyStore(db);
    const now = at('2026-11-15T19:00:00.000Z');
    await store.claim({
      scope,
      key: 'lapsed-many',
      requestHash: 'h',
      expiresAt: at('2026-11-15T18:59:00.000Z'),
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        store.claim({
          scope,
          key: 'lapsed-many',
          requestHash: 'h',
          expiresAt: at('2026-11-15T19:02:00.000Z'),
          now,
        }),
      ),
    );
    expect(results.filter((r) => r.kind === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'existing')).toHaveLength(11);
  });

  it('never lets a request whose claim lapsed delete or overwrite the newer claim', async () => {
    const store = new PgIdempotencyStore(db);
    const first = at('2026-11-15T19:02:00.000Z');
    const second = at('2026-11-15T19:04:01.000Z');
    expect(
      (await store.claim({ scope, key: 'slow', requestHash: 'h', expiresAt: first })).kind,
    ).toBe('claimed');
    // The first request is still running two minutes on; a retry takes the key over.
    const takeover = await store.claim({
      scope,
      key: 'slow',
      requestHash: 'h',
      expiresAt: second,
      now: at('2026-11-15T19:02:01.000Z'),
    });
    expect(takeover.kind).toBe('claimed');
    // The first one now fails (release) or finishes (complete): neither touches the new claim.
    await store.release(scope, 'slow', first);
    await store.complete(scope, 'slow', 201, { run: 1 }, at('2026-11-16T19:00:00Z'), first);
    const seen = await store.claim({ scope, key: 'slow', requestHash: 'h', expiresAt: second });
    expect(seen).toMatchObject({
      kind: 'existing',
      record: { responseStatus: null, expiresAt: second },
    });
    // The newer request completes its own claim.
    await store.complete(scope, 'slow', 201, { run: 2 }, at('2026-11-16T19:00:00Z'), second);
    const done = await store.claim({ scope, key: 'slow', requestHash: 'h', expiresAt: second });
    expect(done).toMatchObject({
      kind: 'existing',
      record: { responseStatus: 201, responseBody: { run: 2 } },
    });
    // A finished answer is not a claim: a release with the old token leaves it.
    await store.release(scope, 'slow', second);
    expect(
      (await store.claim({ scope, key: 'slow', requestHash: 'h', expiresAt: second })).kind,
    ).toBe('existing');
  });

  it('two requests against a lapsed claim: the handler runs once, the other is told it is in progress', async () => {
    const clock = fakeClock('2026-11-15T19:00:00.000Z');
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_reclaim' }),
      clock,
      idGen: new SequenceIdGen(),
      db,
      outbox: { enabled: false },
    });
    let runs = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.post(
      '/v1/reclaim-probe',
      { config: { public: true, idempotency: { scope } } },
      async (_request, reply) => {
        runs++;
        await held;
        return reply.status(201).send({ run: runs });
      },
    );
    await app.ready();
    try {
      // A claim left behind by a hub that died mid-request, lapsed a minute ago.
      await db
        .insertInto('idempotency_keys')
        .values({
          scope,
          key: 'race-1',
          request_hash: requestFingerprint('POST', '/v1/reclaim-probe', { qty: 1 }),
          response_status: null,
          response_body: null,
          expires_at: at('2026-11-15T18:59:00.000Z'),
        })
        .execute();
      const send = () =>
        app.inject({
          method: 'POST',
          url: '/v1/reclaim-probe',
          headers: { 'idempotency-key': 'race-1' },
          payload: { qty: 1 },
        });
      const a = send();
      const b = send();
      // The winner is held in its handler, so the first answer is the loser's.
      const loser = await Promise.race([a, b]);
      expect(loser.statusCode).toBe(409);
      expect(loser.json<{ error: { code: string; retryable: boolean } }>().error).toMatchObject({
        code: 'IDEMPOTENCY_IN_PROGRESS',
        retryable: true,
      });
      release();
      const both = await Promise.all([a, b]);
      expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(runs).toBe(1);
      // The retry after the loser's 409 replays the winner's answer.
      const retry = await send();
      expect(retry.statusCode).toBe(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(runs).toBe(1);
    } finally {
      release();
      await app.close();
    }
  });
});
