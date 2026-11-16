import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StaffingWeekSchema, StoreSettingsSchema } from '@cassidys/contracts';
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
 * The admin Settings tab, staffing section, through the hub: the staffing suggestion numbers
 * are saved by people who plan the schedule (TIME_MANAGE), a bad value is refused with its
 * field named, a save rewrites only its own key inside `locations.settings`, each change is
 * audited with before and after, one press is one change, and the Schedule tab's staffing
 * panel reads what was saved. GET shows each section only to someone with its right.
 */
const base = testDatabaseBaseUrl();

/** Keys other features keep next to staffing, with values jsonb must not reshape. */
const OTHER_KEYS = {
  onlineOrderingPaused: false,
  aiTranscripts: { enabled: false, retentionDays: 30 },
  routeSuggestions: { enabled: true, maxStops: 2 },
  loyalty: { pointsPerDollar: 1.5, tiers: ['Bronze', 'Crème'], note: null },
  zeta: { nested: { deeper: [1, 2.25, { x: 'y' }] } },
};

const VALID = { ordersPerPersonHour: 10, minimumStaff: 3, weeksOfHistory: 8 };
const DEFAULTS = { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 };

describe.skipIf(!base)('shop settings: staffing suggestions (admin Settings tab)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();
  let cashierRights: unknown;
  let keyCounter = 0;
  const nextKey = () => `store-settings-staffing-${String((keyCounter += 1))}`;

  const put = (payload: unknown, headers = staff.manager.headers, key: string | null = nextKey()) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/staffing',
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
  /** Every key but staffing, as PostgreSQL prints it. */
  const othersText = async () =>
    (
      await sql<{ others: string }>`
        select (settings - 'staffing')::text as others from locations where id = ${location}
      `.execute(db)
    ).rows[0]?.others;
  /** Give the cashier role these rights on top of its own (the role table is read per request). */
  const cashierAlsoHas = (...extra: string[]) =>
    sql`
      update roles set permissions = ${JSON.stringify(cashierRights)}::jsonb || ${JSON.stringify(extra)}::jsonb
      where id = 'CASHIER'
    `.execute(db);
  let earlier = new Set<string>();
  const allAudits = () =>
    db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'STAFFING_SETTINGS_CHANGED')
      .execute();
  const audits = async () => (await allAudits()).filter((row) => !earlier.has(row.id));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(
        base ?? '',
        'cassidys_test_api_store_settings_staffing',
      ),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'store_settings_staffing',
        name: 'Store settings staffing',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'store_settings_staffing' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    cashierRights = (
      await db
        .selectFrom('roles')
        .select('permissions')
        .where('id', '=', 'CASHIER')
        .executeTakeFirstOrThrow()
    ).permissions;
  });
  beforeEach(async () => {
    await cashierAlsoHas();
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

  describe('each section only to someone with its right', () => {
    it('neither right: GET and both saves are refused', async () => {
      expect((await app.inject({ method: 'GET', url: '/v1/store-settings' })).statusCode).toBe(401);
      const res = await get(staff.cashier.headers);
      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
      const staffing = await put(VALID, staff.cashier.headers);
      expect(staffing.statusCode).toBe(403);
      expect(staffing.json<{ error: { code: string } }>().error.code).toBe('PERMISSION_DENIED');
      expect((await settings())['staffing']).toBeUndefined();
    });

    it('TIME_MANAGE only: the staffing section alone, and only staffing can be saved', async () => {
      await cashierAlsoHas('TIME_MANAGE');
      const res = await get(staff.cashier.headers);
      expect(res.statusCode, res.body).toBe(200);
      expect(StoreSettingsSchema.parse(res.json())).toEqual({
        staffing: { source: 'DEFAULT', revision: ANY_REVISION, value: DEFAULTS },
      });
      const saved = await put(VALID, staff.cashier.headers);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toEqual({
        staffing: { source: 'SAVED', revision: ANY_REVISION, value: VALID },
      });
      const route = await app.inject({
        method: 'PUT',
        url: '/v1/store-settings/route-suggestions',
        headers: { ...staff.cashier.headers, 'idempotency-key': nextKey() },
        payload: { enabled: true, maxStops: 2, maxSpreadMeters: 1_500, maxWaitMinutes: 4 },
      });
      expect(route.statusCode).toBe(403);
    });

    it('DELIVERY_RUN_MANAGE only: the two delivery sections alone, staffing cannot be saved', async () => {
      await cashierAlsoHas('DELIVERY_RUN_MANAGE');
      const res = await get(staff.cashier.headers);
      expect(res.statusCode, res.body).toBe(200);
      const body = StoreSettingsSchema.parse(res.json());
      expect(Object.keys(body)).toEqual(['routeSuggestions', 'autoDispatch']);
      expect((await put(VALID, staff.cashier.headers)).statusCode).toBe(403);
      expect((await settings())['staffing']).toBeUndefined();
    });

    it('both rights: both sections', async () => {
      await cashierAlsoHas('DELIVERY_RUN_MANAGE', 'TIME_MANAGE');
      const body = StoreSettingsSchema.parse((await get(staff.cashier.headers)).json());
      expect(Object.keys(body).sort()).toEqual(['autoDispatch', 'routeSuggestions', 'staffing']);
      // A manager and the owner have both (and the privacy right, so order texts too).
      for (const who of [staff.manager, staff.owner]) {
        const both = StoreSettingsSchema.parse((await get(who.headers)).json());
        expect(Object.keys(both).sort()).toEqual([
          'autoDispatch',
          'orderTexts',
          'routeSuggestions',
          'staffing',
        ]);
      }
    });
  });

  it('shows the defaults until saved; a partly filled value is completed as the Schedule reads it', async () => {
    expect(StoreSettingsSchema.parse((await get()).json()).staffing).toEqual({
      source: 'DEFAULT',
      revision: ANY_REVISION,
      value: DEFAULTS,
    });
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ ...OTHER_KEYS, staffing: { minimumStaff: 4 } }) })
      .where('id', '=', location)
      .execute();
    expect(StoreSettingsSchema.parse((await get()).json()).staffing).toEqual({
      source: 'SAVED',
      revision: ANY_REVISION,
      value: { ...DEFAULTS, minimumStaff: 4 },
    });
  });

  it('a stored value the Schedule cannot read is shown as unreadable, with the defaults', async () => {
    await db
      .updateTable('locations')
      .set({ settings: JSON.stringify({ ...OTHER_KEYS, staffing: { ordersPerPersonHour: 0 } }) })
      .where('id', '=', location)
      .execute();
    expect(StoreSettingsSchema.parse((await get()).json()).staffing).toEqual({
      source: 'UNREADABLE',
      revision: ANY_REVISION,
      value: DEFAULTS,
    });
  });

  it.each([
    ['ordersPerPersonHour', { ...VALID, ordersPerPersonHour: 0 }],
    ['ordersPerPersonHour', { ...VALID, ordersPerPersonHour: 101 }],
    ['ordersPerPersonHour', { ...VALID, ordersPerPersonHour: 7.5 }],
    ['minimumStaff', { ...VALID, minimumStaff: -1 }],
    ['minimumStaff', { ...VALID, minimumStaff: 21 }],
    ['minimumStaff', { ...VALID, minimumStaff: '2' }],
    ['weeksOfHistory', { ...VALID, weeksOfHistory: 0 }],
    ['weeksOfHistory', { ...VALID, weeksOfHistory: 27 }],
    // Every number is required: a missing one is never filled with the default.
    ['weeksOfHistory', { ordersPerPersonHour: 8, minimumStaff: 2 }],
  ])('refuses a bad %s and names it, saving nothing', async (field, payload) => {
    const res = await put(payload);
    expect(res.statusCode, res.body).toBe(400);
    const error = res.json<{
      error: { code: string; details: { issues: { path: string }[] } };
    }>().error;
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details.issues.map((i) => i.path)).toContain(field);
    expect((await settings())['staffing']).toBeUndefined();
    expect(await audits()).toHaveLength(0);
  });

  it('refuses a field it does not know', async () => {
    const res = await put({ ...VALID, wagePerHour: 15 });
    expect(res.statusCode).toBe(400);
    expect((await settings())['staffing']).toBeUndefined();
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
    expect(StoreSettingsSchema.parse(res.json()).staffing).toEqual({
      source: 'SAVED',
      revision: ANY_REVISION,
      value: VALID,
    });
    expect(await othersText()).toBe(before);
    expect(await settings()).toEqual({ ...OTHER_KEYS, staffing: VALID });
  });

  it('two saves of different keys at the same moment keep both', async () => {
    const route = { enabled: false, maxStops: 1, maxSpreadMeters: 900, maxWaitMinutes: 3 };
    const [staffing, routes, paused] = await Promise.all([
      put(VALID),
      app.inject({
        method: 'PUT',
        url: '/v1/store-settings/route-suggestions',
        headers: { ...staff.owner.headers, 'idempotency-key': nextKey() },
        payload: route,
      }),
      app.inject({
        method: 'PUT',
        url: '/v1/online-ordering',
        headers: staff.manager.headers,
        payload: { paused: true },
      }),
    ]);
    expect(staffing.statusCode, staffing.body).toBe(200);
    expect(routes.statusCode, routes.body).toBe(200);
    expect(paused.statusCode, paused.body).toBe(200);
    expect(await settings()).toEqual({
      ...OTHER_KEYS,
      onlineOrderingPaused: true,
      routeSuggestions: route,
      staffing: VALID,
    });
  });

  it('puts each change on the audit log with before and after, once', async () => {
    expect((await put(VALID)).statusCode).toBe(200);
    const changed = { ...VALID, minimumStaff: 1 };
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
    const reused = await put({ ...VALID, minimumStaff: 1 }, staff.manager.headers, key);
    expect(reused.statusCode).toBe(422);
    expect((await settings())['staffing']).toEqual(VALID);
  });

  it("the Schedule tab's staffing panel reads what was saved", async () => {
    const week = async () =>
      StaffingWeekSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/shift-plan/weeks/2026-11-18/staffing',
            headers: staff.manager.headers,
          })
        ).json(),
      );
    expect((await week()).settings).toEqual(DEFAULTS);
    expect((await put(VALID)).statusCode).toBe(200);
    const saved = await week();
    expect(saved.settings).toEqual(VALID);
    expect(saved.days[0]?.daysLooked).toBe(VALID.weeksOfHistory);
  });
});
