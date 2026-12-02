import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { createDb, newToken, resetAndMigrate, tokenHash, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { WS_CLOSE_REVOKED, WS_RECHECK_MS } from '../src/ws/plugin';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * A6-05: a socket's device and sign-in are checked again on the heartbeat, and a removed
 * terminal's sockets close at once. Without this a stolen terminal keeps hearing orders,
 * kitchen and money events on a socket it already had.
 */
const baseUrl = testDatabaseBaseUrl();

async function until(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Watched {
  socket: WebSocket;
  closed: () => number | undefined;
}

describe.skipIf(baseUrl === undefined)('realtime sockets follow revocation (A6-05)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, wsUrl: string;
  const clock = fakeClock('2026-11-19T18:00:00Z');
  const locationId = systemIdGen.next();
  // Long enough that a busy test machine still answers each ping in time.
  const heartbeatMs = 300;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_ws_revoke'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'wsrevoke',
        name: 'WS revoke',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'wsrevoke' }),
      db,
      clock,
      outbox: { enabled: false },
      realtime: { heartbeatMs },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    wsUrl = `ws://127.0.0.1:${String(address.port)}/v1/ws`;
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  /** A paired kitchen screen with no one signed in. */
  async function screen(name: string): Promise<{ id: string; token: string }> {
    const id = systemIdGen.next(),
      token = newToken();
    await db
      .insertInto('devices')
      .values({
        id,
        location_id: locationId,
        kind: 'KDS',
        name,
        token_hash: tokenHash(token),
        revoked_at: null,
        last_seen_at: null,
        locked_until: null,
      })
      .execute();
    return { id, token };
  }

  async function open(headers: Record<string, string>): Promise<Watched> {
    const res = await app.inject({ method: 'POST', url: '/v1/auth/ws-ticket', headers });
    expect(res.statusCode, res.body).toBe(201);
    const { ticket } = res.json<{ ticket: string }>();
    const socket = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
    let code: number | undefined;
    socket.on('close', (c) => {
      code = c;
    });
    await new Promise<void>((resolve, reject) => {
      socket.on('open', () => {
        resolve();
      });
      socket.on('error', reject);
    });
    return { socket, closed: () => code };
  }

  it('closes on sign-out, session expiry and device removal; device-only screens keep working', async () => {
    const wall = await screen('Make line'),
      stolen = await screen('Expo'),
      removed = await screen('Pass');
    const cashier = await open(staff.cashier.headers),
      manager = await open(staff.manager.headers),
      wallSocket = await open({ 'x-device-token': wall.token }),
      stolenSocket = await open({ 'x-device-token': stolen.token }),
      removedSocket = await open({ 'x-device-token': removed.token });

    // Sign-out: the socket stays open only until its next check, at most 30 s away.
    const out = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: staff.cashier.headers,
    });
    expect(out.statusCode).toBe(204);
    await pause(heartbeatMs * 3);
    expect(cashier.closed()).toBeUndefined(); // not due yet: no query per heartbeat
    clock.advanceSeconds(WS_RECHECK_MS / 1000);
    await until(() => cashier.closed() !== undefined, 'signed-out socket closed');
    expect(cashier.closed()).toBe(WS_CLOSE_REVOKED);

    // Removed in the database without the route: the periodic check finds it.
    await db
      .updateTable('devices')
      .set({ revoked_at: clock.now() })
      .where('id', '=', removed.id)
      .execute();
    clock.advanceSeconds(WS_RECHECK_MS / 1000);
    await until(() => removedSocket.closed() !== undefined, 'removed device socket closed');
    expect(removedSocket.closed()).toBe(WS_CLOSE_REVOKED);

    // Removed by a manager: closed at once, with no clock movement and no check due.
    const revoke = await app.inject({
      method: 'POST',
      url: `/v1/devices/${stolen.id}/revoke`,
      headers: staff.manager.headers,
    });
    expect(revoke.statusCode, revoke.body).toBe(204);
    await until(() => stolenSocket.closed() !== undefined, 'revoked device socket closed');
    expect(stolenSocket.closed()).toBe(WS_CLOSE_REVOKED);

    // Session expiry (idle): the manager's socket closes; the wall screen keeps going.
    clock.advanceSeconds(10 * 60);
    await until(() => manager.closed() !== undefined, 'expired session socket closed');
    expect(manager.closed()).toBe(WS_CLOSE_REVOKED);
    await pause(heartbeatMs * 3);
    expect(wallSocket.closed()).toBeUndefined();
    expect(wallSocket.socket.readyState).toBe(WebSocket.OPEN);
    wallSocket.socket.close();
  });
});
