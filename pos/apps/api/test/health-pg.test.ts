import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, OutboxQueue, resetAndMigrate, type Db } from '@cassidys/database';
import {
  ensureTestDatabase,
  fakeClock,
  SequenceIdGen,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

/**
 * Wave 24 review: health said `ok` with HTTP 200 while its database was down. It now answers
 * 503 `degraded`, and tells how long the oldest due outbox event has waited.
 */
const baseUrl = testDatabaseBaseUrl();
describe.skipIf(baseUrl === undefined)('GET /v1/health against Postgres', () => {
  let url: string;
  let db: Db;
  const locationId = '00000000-0000-7000-8000-00000000a0c3';
  const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_health' });

  beforeAll(async () => {
    url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_health');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'loc_health',
        name: 'Health Test',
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

  it('reports the age of the oldest due outbox event, null when none is due', async () => {
    const clock = fakeClock('2026-11-15T19:00:00.000Z');
    const app = buildApp({
      config,
      clock,
      idGen: new SequenceIdGen(),
      db,
      outbox: { enabled: false },
    });
    try {
      const empty = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({
        status: 'ok',
        checks: { database: 'ok' },
        outboxOldestPendingSeconds: null,
      });

      const event = (id: string, availableAt: string) =>
        OutboxQueue.enqueue(db, {
          id,
          locationId,
          topic: 'orders.test',
          eventType: 'Probe',
          payload: {},
          availableAt: new Date(availableAt),
        });
      // Due 90 s ago, due 10 s ago, and a scheduled job due in an hour (not waiting yet).
      await event('00000000-0000-7000-8000-0000000000e1', '2026-11-15T18:58:30.000Z');
      await event('00000000-0000-7000-8000-0000000000e2', '2026-11-15T18:59:50.000Z');
      await event('00000000-0000-7000-8000-0000000000e3', '2026-11-15T20:00:00.000Z');
      // Sent and dead letters are not pending.
      await event('00000000-0000-7000-8000-0000000000e4', '2026-11-15T10:00:00.000Z');
      await event('00000000-0000-7000-8000-0000000000e5', '2026-11-15T10:00:00.000Z');
      await db
        .updateTable('outbox_events')
        .set({ published_at: new Date('2026-11-15T10:00:01.000Z') })
        .where('id', '=', '00000000-0000-7000-8000-0000000000e4')
        .execute();
      await db
        .updateTable('outbox_events')
        .set({ dead_at: new Date('2026-11-15T10:00:01.000Z') })
        .where('id', '=', '00000000-0000-7000-8000-0000000000e5')
        .execute();

      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'ok', outboxOldestPendingSeconds: 90 });
    } finally {
      await app.close();
      await db.deleteFrom('outbox_events').execute();
    }
  });

  it('answers 503 degraded, with every field, when the database stops answering', async () => {
    const own = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-api-test' });
    const clock = fakeClock('2026-11-15T19:00:00.000Z');
    const app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_health', APP_VERSION: '7.7.7' }),
      clock,
      idGen: new SequenceIdGen(),
      db: own,
      outbox: { enabled: false },
    });
    try {
      await app.ready();
      await own.destroy(); // the database is gone from the hub's point of view
      const res = await app.inject({ method: 'GET', url: '/v1/health' });
      expect(res.statusCode).toBe(503);
      const body = res.json<Record<string, unknown>>();
      expect(body).toMatchObject({
        status: 'degraded',
        service: 'cassidys-hub-api',
        version: '7.7.7',
        locationId: 'loc_health',
        location: { id: locationId, name: 'Health Test' },
        checks: { database: 'down' },
        outboxOldestPendingSeconds: null,
        cardPayments: false,
        onlineOrdering: false,
        internet: 'off',
      });
      expect(body['time']).toBe('2026-11-15T19:00:00.000Z');
      expect(typeof body['uptimeSeconds']).toBe('number');
    } finally {
      await app.close().catch(() => undefined);
    }
  });
});
