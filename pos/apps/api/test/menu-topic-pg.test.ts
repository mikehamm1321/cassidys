import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import {
  MENU_CHANGED_EVENT,
  MenuChangedPayloadSchema,
  type WsEvent,
  type WsServerMessage,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { RealtimeClient } from '@cassidys/realtime';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { topicAllowed } from '../src/ws/plugin';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping menu topic tests');
}

async function until(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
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

it('lets any terminal of the shop hear its own menu topic, and no other shop’s (M8-T08c)', () => {
  const device = { locationId: 'location', deviceId: 'device', employeeId: null };
  expect(topicAllowed(device, 'menu.location')).toBe(true);
  expect(topicAllowed({ ...device, employeeId: 'cashier' }, 'menu.location')).toBe(true);
  expect(topicAllowed(device, 'menu.other')).toBe(false);
});

describe.skipIf(baseUrl === undefined)('menu changes reach open terminals (M8-T08c)', () => {
  let db: Db;
  let app: FastifyInstance;
  let wsUrl: string;
  let staff: StaffFixture;
  const locationId = systemIdGen.next();
  const MENU = `menu.${locationId}`;
  let keys = 0;

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_menu_topic');
    db = createDb({ connectionString: url, max: 8, applicationName: 'cassidys-api-menu-topic' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'menu_topic',
        name: 'Menu Topic',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'menu_topic' }),
      db,
      outbox: { pollMs: 20 },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    wsUrl = `ws://127.0.0.1:${String(address.port)}/v1/ws`;
    staff = await seedStaff(db, app, locationId);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const mint = async (headers: Record<string, string>): Promise<string> => {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/ws-ticket', headers });
    if (res.statusCode !== 201) throw new Error(`ticket: ${String(res.statusCode)} ${res.body}`);
    return `${wsUrl}?ticket=${encodeURIComponent(res.json<{ ticket: string }>().ticket)}`;
  };
  const terminal = async (
    headers: Record<string, string>,
  ): Promise<{ client: RealtimeClient; events: WsEvent[] }> => {
    const events: WsEvent[] = [];
    const client = new RealtimeClient({
      url: () => mint(headers),
      reconnect: false,
      createSocket: (u) => new WebSocket(u),
    });
    client.subscribe(MENU, (e) => {
      if (e.eventType === MENU_CHANGED_EVENT) events.push(e);
    });
    client.connect();
    await until(() => client.position(MENU) !== undefined, 'menu subscribed');
    return { client, events };
  };

  it('a sold-out tap and an editor Publish each reach a second terminal once, carrying only the version', async () => {
    // A terminal with nobody signed in, and one with a cashier: both show the menu.
    const idle = await terminal({ 'x-device-token': staff.deviceToken });
    const cashier = await terminal(staff.cashier.headers);
    try {
      const tap = await app.inject({
        method: 'POST',
        url: '/v1/menu/items/pizza_cheese/availability',
        headers: { ...staff.manager.headers, 'idempotency-key': `menu-${String(++keys)}` },
        payload: { available: false },
      });
      expect(tap.statusCode, tap.body).toBe(200);
      const tapped = tap.json<{ menuVersionId: string; version: number }>();
      await until(
        () => idle.events.length >= 1 && cashier.events.length >= 1,
        'sold-out event on both',
      );

      const draft = await app.inject({
        method: 'GET',
        url: '/v1/admin/menu/draft',
        headers: staff.owner.headers,
      });
      const published = await app.inject({
        method: 'POST',
        url: '/v1/admin/menu/publish',
        headers: { ...staff.owner.headers, 'idempotency-key': `menu-${String(++keys)}` },
        payload: { expectedRevision: draft.json<{ revision: number }>().revision },
      });
      expect(published.statusCode, published.body).toBe(201);
      const version = published.json<{ menuVersionId: string; version: number }>();
      await until(
        () => idle.events.length >= 2 && cashier.events.length >= 2,
        'publish event on both',
      );
      await new Promise((r) => setTimeout(r, 100)); // room for a duplicate to show up

      for (const sink of [idle, cashier]) {
        expect(sink.events).toHaveLength(2);
        expect(sink.events.map((e) => MenuChangedPayloadSchema.parse(e.payload))).toEqual([
          { menuVersionId: tapped.menuVersionId, version: tapped.version },
          { menuVersionId: version.menuVersionId, version: version.version },
        ]);
      }
      // The menu itself (names, prices) never rides the socket.
      expect(JSON.stringify(cashier.events)).not.toMatch(/Cheese|priceCents|items/);
    } finally {
      idle.client.close();
      cashier.client.close();
    }
  });

  it('refuses another shop’s menu topic', async () => {
    const messages: WsServerMessage[] = [];
    const socket = new WebSocket(await mint(staff.cashier.headers));
    socket.on('message', (raw) => {
      messages.push(JSON.parse(rawText(raw)) as WsServerMessage);
    });
    await new Promise<void>((resolve) => {
      socket.on('open', () => {
        resolve();
      });
    });
    socket.send(JSON.stringify({ type: 'subscribe', topics: [MENU, 'menu.someone_else'] }));
    await until(() => messages.filter((m) => m.type !== 'hello').length >= 2, 'two replies');
    const replies = messages
      .filter((m) => m.type !== 'hello')
      .map((m) =>
        m.type === 'error' ? `error:${m.code}` : `${m.type}:${'topic' in m ? m.topic : ''}`,
      );
    expect(replies).toEqual([`subscribed:${MENU}`, 'error:FORBIDDEN_TOPIC']);
    socket.close();
  });
});
