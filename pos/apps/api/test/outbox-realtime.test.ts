import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Topic, WsEvent } from '@cassidys/contracts';
import { createDb, OutboxQueue, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { RealtimeClient } from '@cassidys/realtime';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping outbox -> realtime test');
}

// Topics are keyed by the location row id; a device may only hear its own location (M3-T12).
let ORDERS: Topic;

describe.skipIf(baseUrl === undefined)('outbox -> realtime pump (M1-T10)', () => {
  let db: Db;
  let app: FastifyInstance;
  let url: string;
  let staff: StaffFixture;
  const locationId = systemIdGen.next();
  ORDERS = `orders.${locationId}`;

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
    staff = await seedStaff(db, app, locationId);
  });
  let appClosed = false;
  afterAll(async () => {
    if (!appClosed) await app.close();
    await db.destroy();
  });

  it('an event committed to the outbox reaches a subscribed terminal exactly once', async () => {
    const received: WsEvent[] = [];
    // The upgrade needs a single-use ticket from a paired device (M3-T12).
    const client = new RealtimeClient({
      url: async () => {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/auth/ws-ticket',
          headers: { 'x-device-token': staff.deviceToken },
        });
        return `${url}?ticket=${encodeURIComponent(res.json<{ ticket: string }>().ticket)}`;
      },
      reconnect: false,
    });
    client.subscribe(ORDERS, (e) => received.push(e));
    client.connect();
    const until = async (check: () => boolean | Promise<boolean>, label: string): Promise<void> => {
      const start = Date.now();
      while (!(await check())) {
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

    // Risk R-15: the hub sent it but crashed before marking it sent, so the pump sends it
    // again. The terminal still hears it once.
    await db
      .updateTable('outbox_events')
      .set({ published_at: null, locked_by: null, locked_at: null })
      .where('id', '=', eventId)
      .execute();
    app.outboxPump?.poke();
    await until(async () => (await app.outbox?.stats(new Date()))?.pending === 0, 'redelivered');
    await new Promise((r) => setTimeout(r, 150));
    expect(received).toHaveLength(1);
    expect(app.realtime.latestSeq(ORDERS)).toBe(1);
    client.close();
  });

  // Risk R-09 (playbook MG-09): a second hub process on the same database (a restart that
  // left the old one running) takes the pump over; the old one stops sending events.
  it('lets the newest hub process send events; the older one stops', async () => {
    const newer = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_pump' }),
      db,
      clock: systemClock,
      outbox: { pollMs: 50 },
    });
    await newer.ready();
    try {
      const sentByOld: unknown[] = [];
      const sentByNew: unknown[] = [];
      const oldPublish = app.realtime.publish.bind(app.realtime);
      const newPublish = newer.realtime.publish.bind(newer.realtime);
      app.realtime.publish = (...args) => {
        sentByOld.push(args);
        return oldPublish(...args);
      };
      newer.realtime.publish = (...args) => {
        sentByNew.push(args);
        return newPublish(...args);
      };
      // The old process notices on its next lease check (at most 2 seconds).
      await new Promise((r) => setTimeout(r, 2300));
      for (let i = 0; i < 5; i++)
        await OutboxQueue.enqueue(db, {
          id: systemIdGen.next(),
          locationId,
          topic: ORDERS,
          eventType: 'OrderSubmitted',
          payload: { i },
        });
      app.outboxPump?.poke();
      newer.outboxPump?.poke();
      const start = Date.now();
      while (sentByNew.length < 5 && Date.now() - start < 3000)
        await new Promise((r) => setTimeout(r, 20));
      expect(sentByNew).toHaveLength(5);
      expect(sentByOld).toHaveLength(0);
    } finally {
      await newer.close();
    }
  });

  // M10-T06 load test: cross-terminal updates waited for the pump's next poll (250 ms), close
  // to the 300 ms target. A successful change now wakes the pump at once.
  it('a change made through the hub reaches terminals at once, not at the next poll', async () => {
    // One hub at a time, as in the shop: the first hub here polls every 50 ms and keeps its
    // pump lease for up to 2 s after a newer hub takes over (R-09), so left running it
    // could claim the probe first and send it to its own terminals instead.
    await app.close();
    appClosed = true;
    const slow = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_pump' }),
      db,
      clock: systemClock,
      outbox: { pollMs: 10_000 },
    });
    slow.post('/v1/probe-change', { config: { public: true } }, async (_request, reply) => {
      await OutboxQueue.enqueue(db, {
        id: systemIdGen.next(),
        locationId,
        topic: ORDERS,
        eventType: 'OrderSubmitted',
        payload: { probe: true },
        // Test the wake-up with work already due on the worker's injected clock.
        // PostgreSQL's microsecond default can fall just after its millisecond Date.
        availableAt: slow.clock.now(),
      });
      return reply.status(201).send({ ok: true });
    });
    await slow.listen({ host: '127.0.0.1', port: 0 });
    try {
      const address = slow.server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const received: WsEvent[] = [];
      const client = new RealtimeClient({
        url: async () => {
          const res = await slow.inject({
            method: 'POST',
            url: '/v1/auth/ws-ticket',
            headers: { 'x-device-token': staff.deviceToken },
          });
          return `ws://127.0.0.1:${String(address.port)}/v1/ws?ticket=${encodeURIComponent(res.json<{ ticket: string }>().ticket)}`;
        },
        reconnect: false,
      });
      client.subscribe(ORDERS, (e) => {
        if ((e.payload as { probe?: boolean }).probe) received.push(e);
      });
      client.connect();
      const started = Date.now();
      // Under a full parallel test run the subscription can take seconds: wait for it, and
      // fail plainly if it never comes (an event before it would be missed, not late).
      while (client.position(ORDERS) === undefined && Date.now() - started < 10_000)
        await new Promise((r) => setTimeout(r, 10));
      expect(client.position(ORDERS)).toBeDefined();
      await new Promise((r) => setTimeout(r, 300)); // the pump is idle, waiting 10 s
      const sent = Date.now();
      expect((await slow.inject({ method: 'POST', url: '/v1/probe-change' })).statusCode).toBe(201);
      while (received.length === 0 && Date.now() - sent < 8000)
        await new Promise((r) => setTimeout(r, 10));
      expect(received).toHaveLength(1);
      // The pump's poll is 10 s here: well under it proves the change woke it at once (with
      // room for a loaded test machine; alone it arrives in milliseconds).
      expect(Date.now() - sent).toBeLessThan(5000);
      client.close();
    } finally {
      await slow.close();
    }
  }, 30_000);
});
