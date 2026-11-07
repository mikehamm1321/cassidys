import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Topic, WsEvent } from '@cassidys/contracts';
import { createDb, OutboxQueue, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { RealtimeClient } from '@cassidys/realtime';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping outbox -> realtime test');
}

const ORDERS: Topic = 'orders.loc_pump';

describe.skipIf(baseUrl === undefined)('outbox -> realtime pump (M1-T10)', () => {
  let db: Db;
  let app: FastifyInstance;
  let url: string;
  const locationId = systemIdGen.next();

  beforeAll(async () => {
    const dbUrl = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_outbox');
    db = createDb({ connectionString: dbUrl, max: 4, applicationName: 'cassidys-api-outbox-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'loc_pump',
        name: 'Pump',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_pump' });
    app = buildApp({ config, db, clock: systemClock, outbox: { pollMs: 50 } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    url = `ws://127.0.0.1:${address.port}/v1/ws`;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('an event committed to the outbox reaches a subscribed terminal exactly once', async () => {
    const received: WsEvent[] = [];
    const client = new RealtimeClient({ url, reconnect: false });
    client.subscribe(ORDERS, (e) => received.push(e));
    client.connect();
    const until = async (check: () => boolean, label: string): Promise<void> => {
      const start = Date.now();
      while (!check()) {
        if (Date.now() - start > 3000) throw new Error(`timed out: ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await until(() => client.position(ORDERS) !== undefined, 'subscribed');

    const eventId = systemIdGen.next();
    await db.transaction().execute(async (trx) => {
      await OutboxQueue.enqueue(trx, {
        id: eventId,
        locationId,
        topic: ORDERS,
        eventType: 'OrderSubmitted',
        payload: { orderId: 'o-1', eventId },
      });
    });
    app.outboxPump?.poke();

    await until(() => received.length >= 1, 'event delivered');
    await new Promise((r) => setTimeout(r, 150)); // give a duplicate a chance to show up
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      topic: ORDERS,
      seq: 1,
      eventType: 'OrderSubmitted',
      payload: { orderId: 'o-1', eventId },
    });
    const stats = await app.outbox?.stats(new Date());
    expect(stats).toEqual({ pending: 0, dead: 0, locked: 0 });
    client.close();
  });
});
