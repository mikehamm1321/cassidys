import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import type { OrderSnapshot, WsEvent, WsServerMessage } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { RealtimeClient } from '@cassidys/realtime';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping realtime auth tests');
}

interface TicketResponse {
  ticket: string;
  expiresAt: string;
  path: string;
}

/** The 95th percentile by nearest rank: the value 95 in 100 samples are at or under. */
function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((x, y) => x - y);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Number.NaN;
}

async function until(check: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function rawText(raw: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw as ArrayBuffer).toString('utf8');
}

/** Open a raw socket and report how the upgrade went. */
function tryUpgrade(url: string): Promise<{ status: number } | { opened: true }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      socket.terminate();
    });
    socket.on('open', () => {
      resolve({ opened: true });
      socket.close();
    });
    socket.on('error', (err) => {
      if (!err.message.includes('Unexpected server response')) reject(err);
    });
  });
}

describe.skipIf(baseUrl === undefined)('realtime over an authenticated socket (M3-T12)', () => {
  let db: Db;
  let app: FastifyInstance;
  let httpUrl: string;
  let wsUrl: string;
  let staff: StaffFixture;
  const locationId = systemIdGen.next();
  const ORDERS = `orders.${locationId}`;
  const stationId = systemIdGen.next();
  let keys = 0;

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_wsauth');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-api-wsauth-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'wsauth',
        name: 'WS Auth',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await db
      .insertInto('kitchen_stations')
      .values({
        id: stationId,
        location_id: locationId,
        name: 'Make',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    // These tests run on the real clock; an always-open menu keeps them independent of the hour.
    const doc = placeholderMenuInput(locationId);
    doc.hours = {};
    await menus.saveDraft(locationId, doc, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'wsauth' }),
      db,
      outbox: { pollMs: 20 },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    httpUrl = `http://127.0.0.1:${String(address.port)}`;
    wsUrl = `ws://127.0.0.1:${String(address.port)}/v1/ws`;
    staff = await seedStaff(db, app, locationId);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const ticket = async (headers: Record<string, string>): Promise<TicketResponse> => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/ws-ticket', headers });
    if (res.statusCode !== 201) throw new Error(`ticket: ${String(res.statusCode)} ${res.body}`);
    return res.json<TicketResponse>();
  };

  it('refuses an upgrade without a ticket, with a used ticket, and without a paired device', async () => {
    expect(await tryUpgrade(wsUrl)).toEqual({ status: 401 });
    expect(await tryUpgrade(`${wsUrl}?ticket=not-a-ticket`)).toEqual({ status: 401 });

    const noDevice = await app.inject({ method: 'POST', url: '/v1/auth/ws-ticket' });
    expect(noDevice.statusCode).toBe(401);

    const t = await ticket({ 'x-device-token': staff.deviceToken });
    expect(t.path).toBe(`/v1/ws?ticket=${encodeURIComponent(t.ticket)}`);
    expect(await tryUpgrade(`${wsUrl}?ticket=${encodeURIComponent(t.ticket)}`)).toEqual({
      opened: true,
    });
    // Single use.
    expect(await tryUpgrade(`${wsUrl}?ticket=${encodeURIComponent(t.ticket)}`)).toEqual({
      status: 401,
    });
  });

  it('lets a device hear only its own location', async () => {
    const t = await ticket(staff.cashier.headers);
    const messages: WsServerMessage[] = [];
    const socket = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(t.ticket)}`);
    await new Promise<void>((resolve) => {
      socket.on('open', () => {
        resolve();
      });
    });
    socket.on('message', (raw) => {
      messages.push(JSON.parse(rawText(raw)) as WsServerMessage);
    });
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        topics: [ORDERS, 'orders.someone_else', `kitchen.${stationId}`, 'kitchen.someone_else'],
      }),
    );
    await until(() => messages.filter((m) => m.type !== 'hello').length >= 4, 'four replies');
    const kinds = messages
      .filter((m) => m.type !== 'hello')
      .map(
        (m) => `${m.type}:${'topic' in m ? m.topic : ''}${m.type === 'error' ? `:${m.code}` : ''}`,
      );
    expect(kinds).toEqual([
      `subscribed:${ORDERS}`,
      'error::FORBIDDEN_TOPIC',
      `subscribed:kitchen.${stationId}`,
      'error::FORBIDDEN_TOPIC',
    ]);
    socket.close();
  });

  it('delivers committed cash IDs to managers and refuses a cashier money subscription', async () => {
    const money = `money.${locationId}`,
      events: WsEvent[] = [];
    const t = await ticket(staff.manager.headers);
    const client = new RealtimeClient({
      url: `${wsUrl}?ticket=${encodeURIComponent(t.ticket)}`,
      reconnect: false,
      createSocket: (u) => new WebSocket(u),
    });
    client.subscribe(money, (event) => {
      events.push(event);
    });
    client.connect();
    try {
      await until(() => client.position(money) !== undefined, 'money subscribed');
      const result = await app.inject({
        method: 'POST',
        url: '/v1/cash/commands',
        headers: { ...staff.manager.headers, 'idempotency-key': 'ws-drawer' },
        payload: {
          type: 'CREATE_DRAWER',
          drawerId: systemIdGen.next(),
          name: 'Private till name',
          openingCents: 12345,
        },
      });
      expect(result.statusCode).toBe(200);
      await until(
        () => events.some((e) => e.eventType === 'cash.changed'),
        'cash committed notification',
      );
      expect(events.map((e) => e.eventType)).toEqual(['ledger.posted', 'cash.changed']);
      expect(events.map((e) => Object.keys(e.payload as object).sort())).toEqual([
        ['transactionId'],
        ['commandId', 'drawerId'],
      ]);
      expect(JSON.stringify(events)).not.toMatch(/12345|Private till|balance|amount/);
      const cashierTicket = await ticket(staff.cashier.headers),
        messages: WsServerMessage[] = [];
      const socket = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(cashierTicket.ticket)}`);
      socket.on('message', (raw) => {
        messages.push(JSON.parse(rawText(raw)) as WsServerMessage);
      });
      await new Promise<void>((resolve) => {
        socket.on('open', () => {
          resolve();
        });
      });
      socket.send(JSON.stringify({ type: 'subscribe', topics: [money] }));
      await until(() => messages.some((m) => m.type === 'error'), 'cashier denied');
      expect(messages.some((m) => m.type === 'error' && m.code === 'FORBIDDEN_TOPIC')).toBe(true);
      socket.close();
    } finally {
      client.close();
    }
  });

  it('the latency statistic is the 95th percentile: one slow sample in twenty passes, two do not', () => {
    const fast = Array.from({ length: 18 }, () => 20);
    expect(p95([...fast, 20, 900])).toBe(20);
    expect(p95([...fast, 900, 900])).toBe(900);
    expect(p95([900])).toBe(900);
    expect(p95([])).toBeNaN();
  });

  it('two terminals see an order appear, get its number on submit, and within the latency budget', async () => {
    const mint = async (): Promise<string> => {
      const res = await fetch(`${httpUrl}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: staff.cashier.headers,
      });
      const t = (await res.json()) as TicketResponse;
      return `${wsUrl}?ticket=${encodeURIComponent(t.ticket)}`;
    };
    const a: { events: WsEvent[]; at: number[] } = { events: [], at: [] };
    const b: { events: WsEvent[]; at: number[] } = { events: [], at: [] };
    const open = async (sink: typeof a): Promise<RealtimeClient> => {
      const client = new RealtimeClient({
        url: mint,
        reconnect: false,
        createSocket: (u) => new WebSocket(u),
      });
      client.subscribe(ORDERS, (e) => {
        sink.events.push(e);
        sink.at.push(Date.now());
      });
      client.connect();
      await until(() => client.position(ORDERS) !== undefined, 'subscribed');
      return client;
    };
    const clientA = await open(a);
    const clientB = await open(b);

    const sentAt: number[] = [];
    const post = (url: string, payload: object) =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...staff.cashier.headers, 'idempotency-key': `ws-${String(++keys)}` },
        payload,
      });
    sentAt.push(Date.now());
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, locationId, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(created.statusCode).toBe(201);
    const order = created.json<OrderSnapshot>();
    await until(() => a.events.length >= 1 && b.events.length >= 1, 'order.created on both');
    sentAt.push(Date.now());
    const submitted = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 });
    expect(submitted.statusCode).toBe(200);
    await until(() => a.events.length >= 2 && b.events.length >= 2, 'order.revised on both');

    for (const sink of [a, b]) {
      expect(sink.events.map((e) => e.eventType)).toEqual(['order.created', 'order.revised']);
      const payloads = sink.events.map(
        (e) =>
          e.payload as {
            orderId: string;
            revision: number;
            displayNumber: number | null;
            fulfillmentStatus: string;
          },
      );
      expect(payloads[0]).toMatchObject({
        orderId: order.id,
        revision: 1,
        displayNumber: null,
        fulfillmentStatus: 'DRAFT',
      });
      expect(payloads[1]).toMatchObject({
        orderId: order.id,
        revision: 2,
        displayNumber: 1,
        fulfillmentStatus: 'ACCEPTED',
      });
    }

    // BLUEPRINT §15.3 / M3-T12: p95 < 300 ms on localhost (outbox poll is 20 ms here), from
    // the request leaving one terminal to the event reaching another. A 95th percentile needs
    // samples: 21 events on two terminals are 42, so one event may be slow (the full check
    // runs every package at once) and two may not. The limit is the blueprint's.
    const customer = await defaultCustomer(db, locationId, staff);
    for (let n = 2; n < 21; n += 1) {
      sentAt.push(Date.now());
      const more = await post('/v1/orders', {
        channel: 'COUNTER',
        customer,
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
          ],
          couponCodes: [],
        },
      });
      expect(more.statusCode).toBe(201);
      await until(
        () => a.events.length > n && b.events.length > n,
        `event ${String(n + 1)} on both`,
      );
    }
    const latencies = [a, b].flatMap((sink) =>
      sink.at.map((t, i) => t - (sentAt[i] ?? Number.NaN)),
    );
    expect(latencies).toHaveLength(42);
    expect(p95(latencies)).toBeLessThan(300);
    clientA.close();
    clientB.close();
  });
});
