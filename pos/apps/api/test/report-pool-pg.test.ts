import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createDb, MenuStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp, REPORT_DB_POOL } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Wave R1 (C4): reports read through their own small pool, never the till's. The hub's
 * server wires `REPORT_DB_POOL` (two connections, 15 s a statement); here the app gets such
 * a pool under its own application name, so the test can count its connections on the server.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('reports use their own database pool (wave R1, C4)', () => {
  let db: Db, reportDb: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const location = systemIdGen.next();
  const appName = `cassidys-reports-test-${systemIdGen.next().slice(-12)}`;

  const reportConnections = async () => {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE application_name = ${appName} AND datname = current_database()`.execute(db);
    return rows[0]?.n ?? 0;
  };
  const get = (url: string) => app.inject({ method: 'GET', url, headers: staff.manager.headers });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_pool');
    db = createDb({ connectionString: url });
    reportDb = createDb({ connectionString: url, ...REPORT_DB_POOL, applicationName: appName });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'report_pool',
        name: 'report_pool',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'report_pool' }),
      db,
      reportDb,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await reportDb.destroy();
    await db.destroy();
  });

  it('serves every report route, and never holds more than two connections', async () => {
    // Nothing has used the reports' pool yet.
    expect(await reportConnections()).toBe(0);
    const q = 'from=2026-11-01&to=2026-11-07';
    const urls = [
      `/v1/reports/sales?${q}`,
      `/v1/reports/summary?${q}`,
      `/v1/reports/trend?${q}`,
      `/v1/reports/operations?${q}`,
      `/v1/reports/service?${q}`,
      `/v1/reports/delivery?${q}`,
      `/v1/reports/journal.csv?${q}`,
      `/v1/reports/profitplus.csv?${q}`,
      `/v1/reports/trend/days.csv?${q}`,
      `/v1/reports/operations/employees.csv?${q}`,
    ];
    const first = await get(urls[0] ?? '');
    expect(first.statusCode, first.body).toBe(200);
    // The sales report went through the reports' pool (nothing else uses it).
    expect(await reportConnections()).toBeGreaterThanOrEqual(1);
    const all = await Promise.all(urls.map((u) => get(u)));
    for (const [i, res] of all.entries()) expect(res.statusCode, urls[i]).toBe(200);
    const held = await reportConnections();
    expect(held).toBeGreaterThanOrEqual(1);
    expect(held).toBeLessThanOrEqual(2);
  });

  it('is two connections with a 15 second limit on each statement and a 30 second wait', async () => {
    expect(REPORT_DB_POOL).toEqual({
      max: 2,
      statementTimeoutMillis: 15_000,
      connectionTimeoutMillis: 30_000,
      applicationName: 'cassidys-hub-reports',
    });
    const { rows } = await sql<{ statement_timeout: string }>`SHOW statement_timeout`.execute(
      reportDb,
    );
    expect(rows[0]?.statement_timeout).toBe('15s');
  });
});
