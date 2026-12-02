import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StoreSettingsSchema } from '@cassidys/contracts';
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
 * The admin Settings tab through the hub: route suggestions are read and saved by people who
 * manage delivery runs, a bad value is refused with its field named, a save rewrites only its
 * own key inside `locations.settings` (every other key stays exactly as it was, also when
 * another key is saved at the same moment), each change is audited with before and after,
 * and the dispatch board reads what was saved.
 */
const base = testDatabaseBaseUrl();

/** Keys other features keep next to route suggestions, with values jsonb must not reshape. */
const OTHER_KEYS = {
  onlineOrderingPaused: false,
  aiTranscripts: { enabled: false, retentionDays: 30 },
  loyalty: { pointsPerDollar: 1.5, tiers: ['Bronze', 'Crème'], note: null },
  zeta: { nested: { deeper: [1, 2.25, { x: 'y' }] } },
};

const VALID = {
  enabled: true,
  maxStops: 2,
  maxSpreadMeters: 1_500,
  maxWaitMinutes: 4,
  shop: { latitude: 36.97411, longitude: -122.03079 },
};

describe.skipIf(!base)('shop settings: route suggestions (admin Settings tab)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();
  let keyCounter = 0;
  const nextKey = () => `store-settings-${String((keyCounter += 1))}`;

  const put = (payload: unknown, headers = staff.manager.headers, key: string | null = nextKey()) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/route-suggestions',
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
  /** Every key but route suggestions, as PostgreSQL prints it. */
  const othersText = async () =>
    (
      await sql<{ others: string }>`
        select (settings - 'routeSuggestions')::text as others from locations where id = ${location}
      `.execute(db)
    ).rows[0]?.others;
  // The audit log is append-only: each test looks only at the entries made since it began.
  let earlier = new Set<string>();
  const allAudits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'ROUTE_SUGGESTION_SETTINGS_CHANGED')
      .execute();
  const audits = async () => (await allAudits()).filter((row) => !earlier.has(row.id));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_store_settings'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'store_settings',
        name: 'Store settings',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'store_settings' }),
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
    const open = await app.inject({ method: 'GET', url: '/v1/store-settings' });
    expect(open.statusCode).toBe(401);
    expect((await get(staff.cashier.headers)).statusCode).toBe(403);
    const cashierPut = await put(VALID, staff.cashier.headers);
    expect(cashierPut.statusCode).toBe(403);
    expect(cashierPut.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
    expect((await settings())['routeSuggestions']).toBeUndefined();
    expect((await get(staff.manager.headers)).statusCode).toBe(200);
    expect((await get(staff.owner.headers)).statusCode).toBe(200);
  });

  it('shows the defaults until saved, and says so', async () => {
    const res = await get();
    expect(res.statusCode, res.body).toBe(200);
    expect(StoreSettingsSchema.parse(res.json())).toEqual({
      routeSuggestions: {
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: { enabled: true, maxStops: 3, maxSpreadMeters: 2_000, maxWaitMinutes: 6 },
      },
      // Automatic assignment needs the same right, so it comes with route suggestions.
      autoDispatch: {
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30, minutesPerStop: 3 },
      },
      // A manager also plans the schedule, so the staffing section comes with it.
      staffing: {
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
      },
      // And holds the privacy right, so order texts come too (off; only the owner may switch
      // them on; this hub has no text provider).
      orderTexts: {
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: { enabled: false },
        provider: 'NONE',
        canSwitchOn: false,
      },
    });
  });

  it('a stored value the board cannot read is shown as unreadable, with the defaults', async () => {
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ ...OTHER_KEYS, routeSuggestions: { maxStops: 9 } }) })
      .where('id', '=', location)
      .execute();
    const body = StoreSettingsSchema.parse((await get()).json());
    expect(body.routeSuggestions?.source).toBe('UNREADABLE');
    expect(body.routeSuggestions?.value.maxStops).toBe(3);
  });

  it.each([
    ['maxStops', { ...VALID, maxStops: 4 }],
    ['maxSpreadMeters', { ...VALID, maxSpreadMeters: 20_001 }],
    ['maxSpreadMeters', { ...VALID, maxSpreadMeters: 1_500.5 }],
    ['maxWaitMinutes', { ...VALID, maxWaitMinutes: -1 }],
    ['shop.latitude', { ...VALID, shop: { latitude: 90.5, longitude: 0 } }],
    ['shop.longitude', { ...VALID, shop: { latitude: 0, longitude: -181 } }],
    ['enabled', { ...VALID, enabled: 'yes' }],
    // Every number is required: a missing one is never filled with the default.
    ['maxWaitMinutes', { enabled: true, maxStops: 2, maxSpreadMeters: 1_500 }],
  ])('refuses a bad %s and names it, saving nothing', async (field, payload) => {
    const res = await put(payload);
    expect(res.statusCode, res.body).toBe(400);
    const error = res.json<{
      error: { code: string; details: { issues: { path: string }[] } };
    }>().error;
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details.issues.map((i) => i.path)).toContain(field);
    expect((await settings())['routeSuggestions']).toBeUndefined();
    expect(await audits()).toHaveLength(0);
  });

  it('refuses a field it does not know', async () => {
    const res = await put({ ...VALID, maxDrivers: 2 });
    expect(res.statusCode).toBe(400);
    expect((await settings())['routeSuggestions']).toBeUndefined();
  });

  it('needs an idempotency key', async () => {
    const res = await put(VALID, staff.manager.headers, null);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('saves only its own key: every other key stays byte-for-byte', async () => {
    const before = await othersText();
    const res = await put(VALID);
    expect(res.statusCode, res.body).toBe(200);
    expect(StoreSettingsSchema.parse(res.json()).routeSuggestions).toEqual({
      source: 'SAVED',
      revision: ANY_REVISION,
      value: VALID,
    });
    expect(await othersText()).toBe(before);
    expect(await settings()).toEqual({ ...OTHER_KEYS, routeSuggestions: VALID });
    // Saved without a shop position: the position is cleared, nothing else moves.
    const { shop: _shop, ...noShop } = VALID;
    expect((await put(noShop)).statusCode).toBe(200);
    expect(await othersText()).toBe(before);
    expect((await settings())['routeSuggestions']).toEqual(noShop);
  });

  it('two saves of different keys at the same moment keep both', async () => {
    const [saved, paused] = await Promise.all([
      put(VALID),
      app.inject({
        method: 'PUT',
        url: '/v1/online-ordering',
        headers: staff.manager.headers,
        payload: { paused: true },
      }),
      // A write from outside the hub's routes, merging its own key the same way.
      sql`update locations set settings = settings || '{"elsewhere": 7}'::jsonb where id = ${location}`.execute(
        db,
      ),
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(paused.statusCode, paused.body).toBe(200);
    expect(await settings()).toEqual({
      ...OTHER_KEYS,
      onlineOrderingPaused: true,
      elsewhere: 7,
      routeSuggestions: VALID,
    });
  });

  it('puts each change on the audit log with before and after, once', async () => {
    expect((await put(VALID)).statusCode).toBe(200);
    const changed = { ...VALID, enabled: false };
    expect((await put(changed, staff.owner.headers)).statusCode).toBe(200);
    // The same setting again changes nothing and is not logged again.
    expect((await put(changed, staff.owner.headers)).statusCode).toBe(200);
    const rows = await audits();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.actor_employee_id === staff.manager.employeeId)).toMatchObject({
      device_id: staff.deviceId,
      target_type: 'location',
      target_id: location,
      details: { before: null, after: VALID },
    });
    expect(rows.find((r) => r.actor_employee_id === staff.owner.employeeId)).toMatchObject({
      details: { before: VALID, after: changed },
    });
  });

  it('the same press sent twice is one change: the second is answered from the first', async () => {
    const key = nextKey();
    const first = await put(VALID, staff.manager.headers, key);
    const second = await put(VALID, staff.manager.headers, key);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await audits()).toHaveLength(1);
    // The same key with a different setting is refused, not applied.
    const reused = await put({ ...VALID, maxStops: 1 }, staff.manager.headers, key);
    expect(reused.statusCode).toBe(422);
    expect((await settings())['routeSuggestions']).toEqual(VALID);
  });

  it('the dispatch board reads what was saved', async () => {
    expect((await put({ ...VALID, enabled: false })).statusCode).toBe(200);
    const off = await app.inject({
      method: 'GET',
      url: '/v1/dispatch/route-suggestions',
      headers: staff.manager.headers,
    });
    expect(off.json()).toEqual({ status: 'OFF' });
    expect((await put(VALID)).statusCode).toBe(200);
    const on = await app.inject({
      method: 'GET',
      url: '/v1/dispatch/route-suggestions',
      headers: staff.manager.headers,
    });
    expect(on.json<{ status: string }>().status).toBe('OK');
  });
});
