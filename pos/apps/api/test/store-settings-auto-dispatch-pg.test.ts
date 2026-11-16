import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AutoDispatchSettingsSchema, StoreSettingsSchema } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/** Each shown section carries its revision (backlog 11); its value is the hub's own. */
const ANY_REVISION: unknown = expect.any(String);

/**
 * The admin Settings tab, automatic assignment section, through the hub: read and saved only
 * by people who manage delivery runs, a bad value refused, a save rewrites only its own key,
 * each change audited once with before and after, and what is saved is what the planner's
 * own check (`AutoDispatchSettingsSchema`) reads.
 */
const base = testDatabaseBaseUrl();

const OTHER_KEYS = {
  onlineOrderingPaused: false,
  routeSuggestions: { enabled: true, maxStops: 3, maxSpreadMeters: 2000, maxWaitMinutes: 6 },
  zeta: { nested: { deeper: [1, 2.25, { x: 'y' }] } },
};
const DEFAULTS = { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30, minutesPerStop: 3 };
const VALID = { enabled: false, kitchenMinutes: 20, averageSpeedKmh: 25, minutesPerStop: 4 };

describe.skipIf(!base)('shop settings: automatic delivery assignment', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-14T19:00:00Z');
  const location = systemIdGen.next();
  let keyCounter = 0;
  const nextKey = () => `store-settings-auto-${String((keyCounter += 1))}`;
  const put = (payload: unknown, headers = staff.manager.headers, key: string | null = nextKey()) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/auto-dispatch',
      headers: key === null ? headers : { ...headers, 'idempotency-key': key },
      payload: payload as Record<string, unknown>,
    });
  const get = (headers: Record<string, string> = staff.manager.headers) =>
    app.inject({ method: 'GET', url: '/v1/store-settings', headers });
  const settings = async () =>
    (
      await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', location)
        .executeTakeFirstOrThrow()
    ).settings;
  const othersText = async () =>
    (
      await sql<{ others: string }>`
        select (settings - 'autoDispatch')::text as others from locations where id = ${location}
      `.execute(db)
    ).rows[0]?.others;
  let earlier = new Set<string>();
  const allAudits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'AUTO_DISPATCH_SETTINGS_CHANGED')
      .execute();
  const audits = async () => (await allAudits()).filter((row) => !earlier.has(row.id));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(
        base ?? '',
        'cassidys_test_api_store_settings_auto',
      ),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'store_settings_auto',
        name: 'Store settings auto',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'store_settings_auto' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  beforeEach(async () => {
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify(OTHER_KEYS) })
      .where('id', '=', location)
      .execute();
    earlier = new Set((await allAudits()).map((row) => row.id));
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs the delivery run right: no credential and a cashier are refused', async () => {
    const anonymous = await app.inject({
      method: 'PUT',
      url: '/v1/store-settings/auto-dispatch',
      headers: { 'idempotency-key': nextKey() },
      payload: VALID,
    });
    expect(anonymous.statusCode).toBe(401);
    const res = await put(VALID, staff.cashier.headers);
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
    // A cashier is not shown the section either.
    expect((await get(staff.cashier.headers)).statusCode).toBe(403);
    expect((await settings())['autoDispatch']).toBeUndefined();
  });

  it('shows the defaults (on) until saved, and says so', async () => {
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(StoreSettingsSchema.parse(res.json()).autoDispatch).toEqual({
      source: 'DEFAULT',
      revision: ANY_REVISION,
      value: DEFAULTS,
    });
  });

  it('a stored value the planner cannot read is shown as unreadable, with the defaults', async () => {
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ ...OTHER_KEYS, autoDispatch: { kitchenMinutes: 0 } }) })
      .where('id', '=', location)
      .execute();
    expect(StoreSettingsSchema.parse((await get()).json()).autoDispatch).toEqual({
      source: 'UNREADABLE',
      revision: ANY_REVISION,
      value: DEFAULTS,
    });
  });

  it.each([
    ['a missing number', { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30 }],
    ['kitchen minutes of 0', { ...VALID, kitchenMinutes: 0 }],
    ['a speed of 101', { ...VALID, averageSpeedKmh: 101 }],
    ['half a minute at the door', { ...VALID, minutesPerStop: 2.5 }],
    ['a field it does not know', { ...VALID, maxStops: 5 }],
  ])('refuses %s and saves nothing', async (_, payload) => {
    const res = await put(payload);
    expect(res.statusCode).toBe(400);
    expect((await settings())['autoDispatch']).toBeUndefined();
    expect(await audits()).toHaveLength(0);
  });

  it('needs an idempotency key', async () => {
    expect((await put(VALID, staff.manager.headers, null)).statusCode).toBe(400);
    expect((await settings())['autoDispatch']).toBeUndefined();
  });

  it('saves only its own key, audits it once with before and after, and the planner can read it', async () => {
    const before = await othersText();
    const res = await put(VALID);
    expect(res.statusCode, res.body).toBe(200);
    expect(StoreSettingsSchema.parse(res.json()).autoDispatch).toEqual({
      source: 'SAVED',
      revision: ANY_REVISION,
      value: VALID,
    });
    expect(await othersText()).toBe(before);
    expect(AutoDispatchSettingsSchema.parse((await settings())['autoDispatch'])).toEqual(VALID);
    const logged = await audits();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ actor_employee_id: staff.manager.employeeId });
    expect(JSON.stringify(logged[0])).toContain('"kitchenMinutes":20');
    // Saving the same again changes nothing and is not logged again.
    expect((await put(VALID)).statusCode).toBe(200);
    expect(await audits()).toHaveLength(1);
  });

  it('the same press sent twice is one change', async () => {
    const key = nextKey();
    const first = await put(VALID, staff.manager.headers, key);
    const second = await put(VALID, staff.manager.headers, key);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(await audits()).toHaveLength(1);
  });
});
