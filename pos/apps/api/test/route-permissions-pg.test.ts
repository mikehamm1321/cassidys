import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { ROLE_PERMISSIONS, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M10-T02 security review, role escalation: every route the hub serves (from its own route
 * list, so a new route is covered without editing this test) refuses a request with no
 * credential, and a route that needs a permission refuses a role without it: a cashier, and
 * a manager for the owner-only ones. The auth check runs before the body is read, so empty
 * bodies and made-up ids are enough.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: route permission tests skipped');

describe.skipIf(!base)('role escalation across every route (M10-T02)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next();
  const id = systemIdGen.next();
  const call = (method: string, url: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: method as 'GET',
      url: url.replace(/:[A-Za-z]+/g, id),
      headers: { ...headers, 'idempotency-key': systemIdGen.next() },
      ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }),
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_route_perms'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'route_perms',
        name: 'Route permissions',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'route_perms' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('every route but the reviewed public ones refuses a request with no credential', async () => {
    const guarded = app.routeAccess.filter((r) => r.access !== 'public' && r.url !== '/v1/ws');
    expect(guarded.length).toBeGreaterThan(70);
    for (const route of guarded) {
      const res = await call(route.method, route.url);
      expect([401], `${route.method} ${route.url} answered ${String(res.statusCode)}`).toContain(
        res.statusCode,
      );
    }
  });

  it('a cashier is refused every route that needs a permission cashiers do not have', async () => {
    const cashier = new Set<string>(ROLE_PERMISSIONS.CASHIER);
    const above = app.routeAccess.filter(
      (r) =>
        !['public', 'device', 'integration', 'staff'].includes(r.access) && !cashier.has(r.access),
    );
    expect(above.length).toBeGreaterThan(30);
    for (const route of above) {
      const res = await call(route.method, route.url, staff.cashier.headers);
      expect(res.statusCode, `${route.method} ${route.url} (${route.access})`).toBe(403);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
    }
  });

  it('a manager is refused the owner-only routes (staff, PINs, pay rates)', async () => {
    const manager = new Set<string>(ROLE_PERMISSIONS.MANAGER);
    const ownerOnly = app.routeAccess.filter(
      (r) =>
        !['public', 'device', 'integration', 'staff'].includes(r.access) && !manager.has(r.access),
    );
    expect(ownerOnly.map((r) => r.access).sort()).toEqual(
      expect.arrayContaining(['PAY_RATES_MANAGE', 'STAFF_MANAGE']),
    );
    for (const route of ownerOnly) {
      const res = await call(route.method, route.url, staff.manager.headers);
      expect(res.statusCode, `${route.method} ${route.url} (${route.access})`).toBe(403);
    }
  });
});
