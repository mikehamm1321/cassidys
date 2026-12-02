import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDb, IntegrationKeyStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { requireIntegration } from '../src/auth/plugin';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { REDACT_PATHS } from '../src/logging';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('integration API keys on the hub (M7-T03a)', () => {
  let db: Db, app: FastifyInstance, keys: IntegrationKeyStore, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T05:00:00Z');
  const location = systemIdGen.next();
  const elsewhere = systemIdGen.next();
  let agentKey = '';
  let webKey = '';
  let foreignKey = '';

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_integrations'),
    });
    await resetAndMigrate(db);
    for (const [id, slug] of [
      [location, 'integrations'],
      [elsewhere, 'integrations_other'],
    ] as const)
      await db
        .insertInto('locations')
        .values({
          id,
          slug,
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    keys = new IntegrationKeyStore(db);
    const make = async (locationId: string, scope: 'ai-orders' | 'web-orders') =>
      (
        await keys.create({
          id: systemIdGen.next(),
          locationId,
          name: 'Phone agent',
          scope,
          now: clock.now(),
        })
      ).key;
    agentKey = await make(location, 'ai-orders');
    webKey = await make(location, 'web-orders');
    foreignKey = await make(elsewhere, 'ai-orders');
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'integrations' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    // A scoped route, as M7-T03's ai-orders routes will declare.
    app.get(
      '/v1/test/ai-only',
      { config: { auth: { mode: 'integration', scope: 'ai-orders' } } },
      (request) => ({ ok: requireIntegration(request).scope }),
    );
    // A route that forgot its scope (only possible through a cast or plain JS) fails closed.
    app.get(
      '/v1/test/no-scope',
      {
        config: {
          auth: { mode: 'integration' } as unknown as { mode: 'integration'; scope: 'any' },
        },
      },
      () => ({ ok: true }),
    );
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const whoami = (key?: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/integrations/whoami',
      ...(key === undefined ? {} : { headers: { 'x-api-key': key } }),
    });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  it('tells a key holder which key and scope it uses, never the key', async () => {
    const res = await whoami(agentKey);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      name: 'Phone agent',
      scope: 'ai-orders',
      keyPrefix: agentKey.slice(0, 10),
    });
    expect(res.body).not.toContain(agentKey.slice(10));
  });

  it('refuses a missing, unknown, other-location or revoked key with one answer', async () => {
    const missing = await whoami();
    expect([missing.statusCode, code(missing)]).toEqual([401, 'INTEGRATION_KEY_REQUIRED']);
    for (const bad of [
      'nope',
      `${agentKey.slice(0, -1)}${agentKey.endsWith('A') ? 'B' : 'A'}`,
      foreignKey,
    ]) {
      const res = await whoami(bad);
      expect([res.statusCode, code(res)]).toEqual([401, 'INTEGRATION_KEY_INVALID']);
    }
    const doomed = await keys.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Retired agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    expect((await whoami(doomed.key)).statusCode).toBe(200);
    await keys.revoke(location, doomed.row.id, clock.now());
    const revoked = await whoami(doomed.key);
    expect([revoked.statusCode, code(revoked)]).toEqual([401, 'INTEGRATION_KEY_INVALID']);
  });

  it('enforces the route scope, and a staff session is not a key', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/v1/test/ai-only',
      headers: { 'x-api-key': agentKey },
    });
    expect(ok.json()).toEqual({ ok: 'ai-orders' });
    const web = await app.inject({
      method: 'GET',
      url: '/v1/test/ai-only',
      headers: { 'x-api-key': webKey },
    });
    expect([web.statusCode, code(web)]).toEqual([403, 'INTEGRATION_SCOPE_DENIED']);
    const unscoped = await app.inject({
      method: 'GET',
      url: '/v1/test/no-scope',
      headers: { 'x-api-key': agentKey },
    });
    expect([unscoped.statusCode, code(unscoped)]).toEqual([403, 'INTEGRATION_SCOPE_DENIED']);
    const bearer = await app.inject({
      method: 'GET',
      url: '/v1/test/ai-only',
      headers: { authorization: `Bearer ${agentKey}` },
    });
    expect(bearer.statusCode).toBe(401);
  });

  it('never mixes keys with staff sessions or device tokens', async () => {
    // A real signed-in owner (session and paired device) is not an integration.
    const asStaff = await app.inject({
      method: 'GET',
      url: '/v1/integrations/whoami',
      headers: staff.owner.headers,
    });
    expect([asStaff.statusCode, code(asStaff)]).toEqual([401, 'INTEGRATION_KEY_REQUIRED']);
    // A key is not a staff session, and not a paired device.
    const onStaffRoute = await app.inject({
      method: 'GET',
      url: '/v1/printing/health',
      headers: { 'x-api-key': agentKey },
    });
    expect(onStaffRoute.statusCode).toBe(401);
    const onDeviceRoute = await app.inject({
      method: 'GET',
      url: '/v1/auth/employees',
      headers: { 'x-api-key': agentKey },
    });
    expect(onDeviceRoute.statusCode).toBe(401);
  });

  it('records when a key was last used', async () => {
    const fresh = await keys.create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'Counting agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    expect(fresh.row.lastUsedAt).toBeNull();
    expect((await whoami(fresh.key)).statusCode).toBe(200);
    expect((await keys.byKey(fresh.key))?.lastUsedAt).toEqual(clock.now());
  });

  it('keeps the key header out of logs', () => {
    expect(REDACT_PATHS).toContain('req.headers["x-api-key"]');
  });
});
