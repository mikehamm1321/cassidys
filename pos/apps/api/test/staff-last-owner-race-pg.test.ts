import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import {
  createDb,
  hashPin,
  newToken,
  resetAndMigrate,
  StaffStore,
  tokenHash,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { staffHeaders } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping the last-owner race test');
}

interface ErrorBody {
  error: { code: string };
}

type Move = 'deactivate' | 'demote';

/** Lets the two requests leave their route handlers together, once both are signed in. */
class Barrier {
  private waiting: (() => void)[] = [];
  async arrive(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
      if (this.waiting.length === 2) {
        for (const go of this.waiting) go();
        this.waiting = [];
      }
    });
  }
}

/**
 * Two owners deactivating or demoting each other at the same instant, each through its own
 * hub process and database pool (separate connections). Without one lock around the check
 * and the write, both read "two active owners" and both succeed, leaving none.
 */
describe.skipIf(baseUrl === undefined)('the last active owner under a race', () => {
  const ROUNDS = 24;
  let db: Db;
  const pools: Db[] = [];
  const apps: FastifyInstance[] = [];
  const clock = fakeClock('2026-11-10T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const barrier = new Barrier();
  let deviceToken = '';
  let pinHash = '';

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_staff_race');
    db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-api-race-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'staff_race',
        name: 'Staff race',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    for (const name of ['a', 'b']) {
      const pool = createDb({
        connectionString: url,
        max: 3,
        applicationName: `cassidys-api-race-${name}`,
      });
      pools.push(pool);
      const app = buildApp({
        config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'staff_race' }),
        db: pool,
        clock,
      });
      await app.ready();
      // Both requests are past sign-in and permissions before either reaches the rule.
      const auth = app.auth;
      if (auth === undefined) throw new Error('auth missing');
      const deactivate = auth.deactivate.bind(auth);
      const setRole = auth.setRole.bind(auth);
      auth.deactivate = async (...args) => {
        await barrier.arrive();
        return deactivate(...args);
      };
      auth.setRole = async (...args) => {
        await barrier.arrive();
        return setRole(...args);
      };
      apps.push(app);
    }
    deviceToken = newToken();
    await new StaffStore(db).registerDevice({
      id: systemIdGen.next(),
      locationId,
      kind: 'TERMINAL',
      name: 'Race terminal',
      tokenHash: tokenHash(deviceToken),
      now: clock.now(),
    });
    pinHash = await hashPin('4321');
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    for (const pool of pools) await pool.destroy();
    await db.destroy();
  });

  /** A fresh active owner with a signed-in session, straight into the database. */
  const owner = async (name: string): Promise<{ id: string; headers: Record<string, string> }> => {
    const store = new StaffStore(db);
    const id = systemIdGen.next();
    const now = clock.now();
    await store.createEmployee({
      id,
      locationId,
      displayName: name,
      roleId: 'OWNER',
      pinHash,
      now,
    });
    const token = newToken();
    await store.createSession({
      id: systemIdGen.next(),
      locationId,
      employeeId: id,
      deviceId: (await store.listDevices(locationId))[0]?.id ?? '',
      tokenHash: tokenHash(token),
      now,
      expiresAt: new Date(now.getTime() + 3_600_000),
      idleTimeoutSeconds: 3600,
    });
    return { id, headers: staffHeaders(token, deviceToken) };
  };

  const send = (
    app: FastifyInstance,
    move: Move,
    headers: Record<string, string>,
    targetId: string,
  ): Promise<LightMyRequestResponse> =>
    move === 'deactivate'
      ? app.inject({ method: 'POST', url: `/v1/staff/${targetId}/deactivate`, headers })
      : app.inject({
          method: 'POST',
          url: `/v1/staff/${targetId}/role`,
          headers,
          payload: { roleId: 'MANAGER' },
        });

  it('lets exactly one of two owners remove the other; one active owner always remains', async () => {
    const moves: [Move, Move][] = [
      ['deactivate', 'deactivate'],
      ['demote', 'demote'],
      ['deactivate', 'demote'],
      ['demote', 'deactivate'],
    ];
    const [appA, appB] = apps;
    if (appA === undefined || appB === undefined) throw new Error('apps missing');
    for (let round = 0; round < ROUNDS; round++) {
      // Exactly two active owners at the start of every round.
      await db
        .updateTable('employees')
        .set({ active: false })
        .where('location_id', '=', locationId)
        .execute();
      const p = await owner(`P${String(round)}`);
      const q = await owner(`Q${String(round)}`);
      const [moveP, moveQ] = moves[round % moves.length] ?? ['deactivate', 'deactivate'];

      const results = await Promise.all([
        send(appA, moveP, p.headers, q.id),
        send(appB, moveQ, q.headers, p.id),
      ]);

      const ok = results.filter((r) => r.statusCode === 200 || r.statusCode === 204);
      const refused = results.filter((r) => r.statusCode === 409);
      expect(ok, `round ${String(round)}: ${results.map((r) => r.body).join(' | ')}`).toHaveLength(
        1,
      );
      expect(refused).toHaveLength(1);
      expect(refused[0]?.json<ErrorBody>().error.code).toBe('LAST_OWNER');
      const owners = await db
        .selectFrom('employees')
        .select('id')
        .where('location_id', '=', locationId)
        .where('active', '=', true)
        .where('role_id', '=', 'OWNER')
        .execute();
      expect(owners).toHaveLength(1);
      // Only the change that happened is on the audit log.
      const audits = await db
        .selectFrom('audit_logs')
        .select('action')
        .where('action', 'in', ['STAFF_DEACTIVATED', 'STAFF_ROLE_CHANGED'])
        .where('target_id', 'in', [p.id, q.id])
        .execute();
      expect(audits).toHaveLength(1);
    }
  });
});
