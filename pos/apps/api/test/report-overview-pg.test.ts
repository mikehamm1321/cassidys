import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  OverviewReportSchema,
  ReportTargetsSettingSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * RPT-O through the API: GET /v1/reports/overview and the report targets settings
 * (GET and PUT /v1/store-settings/report-targets).
 *
 * One pickup of Bread Sticks ($8.49 on Cassidy's menu) sent and fired at 6:30 PM on Monday
 * 2026-11-09 in Watsonville and marked ready 30 minutes later; nothing on Sunday. So: net
 * $8.49 over 1 order, nothing before to compare with; the kitchen's 9 in 10 is the one time,
 * 1800 s, over the 25-minute line; no deliveries; nobody clocked in, so labor is $0.00 of
 * $8.49 = 0%.
 */
const base = testDatabaseBaseUrl();
const ANY_REVISION: unknown = expect.any(String);
const DEFAULT_DAYPARTS = { lunch: '11:00', afternoon: '14:00', dinner: '17:00', late: '21:00' };
const VALID = { laborTargetBps: 2_600, lateDeliveryMinutes: 30, dayparts: DEFAULT_DAYPARTS };
/** Keys other features keep beside the report targets. */
const OTHER_KEYS = {
  onlineOrderingPaused: false,
  staffing: { ordersPerPersonHour: 9, minimumStaff: 2, weeksOfHistory: 6 },
  zeta: { nested: [1, 2.25, { x: 'y' }] },
};

describe.skipIf(!base)('Overview and report targets (RPT-O)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const key = () => `rpt-o-${String(++n)}`;
  type Who = 'owner' | 'manager' | 'cashier';
  const get = (url: string, who: Who = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const put = (payload: unknown, who: Who = 'manager', idempotencyKey = key()) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/report-targets',
      headers: { ...staff[who].headers, 'idempotency-key': idempotencyKey },
      payload: payload as Record<string, unknown>,
    });
  const overview = async (who: Who = 'manager', q = 'from=2026-11-09&to=2026-11-09') => {
    const res = await get(`/v1/reports/overview?${q}`, who);
    expect(res.statusCode, res.body).toBe(200);
    return OverviewReportSchema.parse(res.json());
  };
  const targets = async (who: Who = 'manager') => {
    const res = await get('/v1/store-settings/report-targets', who);
    expect(res.statusCode, res.body).toBe(200);
    return ReportTargetsSettingSchema.parse(res.json());
  };
  const settings = async () =>
    (
      await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', location)
        .executeTakeFirstOrThrow()
    ).settings;
  const setSettings = (value: Record<string, unknown>) =>
    db
      .updateTable('locations')
      .set({ settings: JSON.stringify(value) })
      .where('id', '=', location)
      .execute();
  let earlier = new Set<string>();
  const audits = async () =>
    (
      await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('action', '=', 'REPORT_TARGETS_SETTINGS_CHANGED')
        .execute()
    ).filter((row) => !earlier.has(row.id));

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_overview'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'overview_api',
        name: 'Overview API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'overview_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    const post = (url: string, payload: object) =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...staff.manager.headers, 'idempotency-key': key() },
        payload,
      });
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    let o = created.json<OrderSnapshot>();
    const sent = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(sent.statusCode, sent.body).toBe(200);
    o = sent.json<OrderSnapshot>();
    const fired = await post(`/v1/orders/${o.id}/fulfillment`, {
      expectedRevision: o.revision,
      action: 'FIRE',
    });
    expect(fired.statusCode, fired.body).toBe(200);
    o = fired.json<OrderSnapshot>();
    clock.set('2026-11-10T03:00:00Z');
    staff = await refreshLogins(app, staff);
    const ready = await post(`/v1/orders/${o.id}/fulfillment`, {
      expectedRevision: o.revision,
      action: 'READY',
    });
    expect(ready.statusCode, ready.body).toBe(200);
  });
  beforeEach(async () => {
    earlier = new Set((await audits()).map((row) => row.id));
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  describe('GET /v1/reports/overview', () => {
    it('a manager: the figures and what needs a look, with no labor part', async () => {
      await setSettings({});
      const r = await overview('manager');
      expect(r.netSales).toEqual({ now: 849, before: 0, change: 849, changeBps: null });
      expect(r.orders).toEqual({ now: 1, before: 0, change: 1, changeBps: null });
      expect(r.averageTicket).toEqual({ now: 849, before: 0, change: 849, changeBps: null });
      expect(r.hadPreviousSales).toBe(false);
      expect(r.lateDeliveries).toBeNull();
      expect(r.kitchen).toEqual({ orders: 1, p90Seconds: 1_800, change: null });
      expect(r).not.toHaveProperty('labor');
      expect(r.needsALook).toEqual([
        {
          rule: 'kitchen-slow',
          key: 'kitchen-slow',
          sentence: '9 in 10 orders were ready within 30 minutes of being sent, over 25 minutes.',
          figure: { value: 1_800, unit: 'SECONDS' },
          threshold: { value: 1_500, unit: 'SECONDS' },
          tab: 'kitchen',
        },
      ]);
      // Nothing labor-shaped is sent to a manager at all.
      const raw = (await get('/v1/reports/overview?from=2026-11-09&to=2026-11-09')).body;
      expect(raw).not.toMatch(/labor/i);
    });

    it('the owner: labor against the target as well', async () => {
      await setSettings({});
      const r = await overview('owner');
      expect(r.labor).toEqual({
        status: 'MEASURED',
        laborBps: 0,
        targetBps: 2_600,
        missingRates: [],
        openShifts: 0,
      });
      expect(r.needsALook.map((i) => i.rule)).toEqual(['kitchen-slow']);
    });

    it('the owner, over 62 days: no labor figures, and says why', async () => {
      // 2026-09-08 to 2026-11-09: 23 + 31 + 9 = 63 days.
      const r = await overview('owner', 'from=2026-09-08&to=2026-11-09');
      expect(r.labor).toEqual({ status: 'RANGE_TOO_LONG', maxDays: 62, targetBps: 2_600 });
    });

    it('is for managers, at most 366 days, the start on or before the end', async () => {
      const url = (q: string) => `/v1/reports/overview?${q}`;
      expect((await get(url('from=2026-11-09&to=2026-11-09'), 'cashier')).statusCode).toBe(403);
      expect((await get(url('from=2026-11-10&to=2026-11-09'))).statusCode).toBe(400);
      expect((await get(url('from=2025-11-08&to=2026-11-09'))).statusCode).toBe(400);
      expect((await get(url('from=2026-11-09'))).statusCode).toBe(400);
      // 2025-11-09 to 2026-11-09 is 366 days: allowed.
      expect((await get(url('from=2025-11-09&to=2026-11-09'))).statusCode).toBe(200);
    });
  });

  describe('report targets settings', () => {
    beforeEach(async () => {
      await setSettings(OTHER_KEYS);
    });

    it('shows the defaults until saved; only the owner may change the labor target', async () => {
      const expected = {
        source: 'DEFAULT',
        revision: ANY_REVISION,
        value: { laborTargetBps: 2_600, lateDeliveryMinutes: 45, dayparts: DEFAULT_DAYPARTS },
      };
      expect(await targets('manager')).toEqual({ ...expected, canChangeLaborTarget: false });
      expect(await targets('owner')).toEqual({ ...expected, canChangeLaborTarget: true });
      expect((await get('/v1/store-settings/report-targets', 'cashier')).statusCode).toBe(403);
    });

    it('reads a partly saved value with the defaults, and a bad one as unreadable', async () => {
      await setSettings({ ...OTHER_KEYS, reportTargets: { laborTargetBps: 2_800 } });
      expect(await targets()).toMatchObject({
        source: 'SAVED',
        value: { laborTargetBps: 2_800, lateDeliveryMinutes: 45 },
      });
      await setSettings({
        ...OTHER_KEYS,
        reportTargets: { laborTargetBps: 2_800, lateDeliveryMinutes: 5 },
      });
      // Each field on its own: the good one is used, the bad one is its default.
      expect(await targets()).toMatchObject({
        source: 'UNREADABLE',
        value: { laborTargetBps: 2_800, lateDeliveryMinutes: 45 },
      });
      // Starts out of order are what the summary ignores: the defaults.
      await setSettings({
        ...OTHER_KEYS,
        reportDayparts: { lunch: '14:00', afternoon: '11:00', dinner: '17:00', late: '21:00' },
      });
      expect(await targets()).toMatchObject({
        source: 'UNREADABLE',
        value: { dayparts: DEFAULT_DAYPARTS },
      });
      await setSettings({
        ...OTHER_KEYS,
        reportDayparts: { lunch: '10:30', afternoon: '14:00', dinner: '16:30', late: '22:00' },
      });
      expect(await targets()).toMatchObject({
        source: 'SAVED',
        value: {
          dayparts: { lunch: '10:30', afternoon: '14:00', dinner: '16:30', late: '22:00' },
        },
      });
    });

    it.each([
      ['laborTargetBps', { ...VALID, laborTargetBps: 10_001 }],
      ['laborTargetBps', { ...VALID, laborTargetBps: -1 }],
      ['laborTargetBps', { ...VALID, laborTargetBps: 2_600.5 }],
      ['lateDeliveryMinutes', { ...VALID, lateDeliveryMinutes: 9 }],
      ['lateDeliveryMinutes', { ...VALID, lateDeliveryMinutes: 181 }],
      ['lateDeliveryMinutes', { ...VALID, lateDeliveryMinutes: '45' }],
      // Every field is required: a missing one is never filled with the default.
      ['lateDeliveryMinutes', { laborTargetBps: 2_600, dayparts: DEFAULT_DAYPARTS }],
      ['dayparts.lunch', { ...VALID, dayparts: { ...DEFAULT_DAYPARTS, lunch: '25:00' } }],
      // The summary's rule: the starts follow one another from the 4 AM cutoff.
      ['dayparts', { ...VALID, dayparts: { ...DEFAULT_DAYPARTS, lunch: '15:00' } }],
    ])('refuses a bad %s and names it, saving nothing', async (field, payload) => {
      const res = await put(payload);
      expect(res.statusCode, res.body).toBe(400);
      const error = res.json<{
        error: { code: string; details: { issues: { path: string }[] } };
      }>().error;
      expect(error.code).toBe('VALIDATION_FAILED');
      expect(error.details.issues.map((i) => i.path)).toContain(field);
      expect(await settings()).toEqual(OTHER_KEYS);
      expect(await audits()).toHaveLength(0);
    });

    it('a manager saves the late minutes and dayparts; only those two keys change; audited once', async () => {
      const loaded = await targets('manager');
      const body = {
        ...VALID,
        dayparts: { lunch: '10:30', afternoon: '14:00', dinner: '16:30', late: '22:00' },
        expectedRevision: loaded.revision,
      };
      const idem = key();
      const res = await put(body, 'manager', idem);
      expect(res.statusCode, res.body).toBe(200);
      expect(ReportTargetsSettingSchema.parse(res.json())).toEqual({
        source: 'SAVED',
        revision: ANY_REVISION,
        value: { laborTargetBps: 2_600, lateDeliveryMinutes: 30, dayparts: body.dayparts },
        canChangeLaborTarget: false,
      });
      // The same press sent again is the same change.
      expect((await put(body, 'manager', idem)).statusCode).toBe(200);
      expect(await settings()).toEqual({
        ...OTHER_KEYS,
        reportTargets: { laborTargetBps: 2_600, lateDeliveryMinutes: 30 },
        reportDayparts: body.dayparts,
      });
      const logged = await audits();
      expect(logged).toHaveLength(1);
      expect(logged[0]?.details).toEqual({
        before: { reportTargets: null, reportDayparts: null },
        after: {
          reportTargets: { laborTargetBps: 2_600, lateDeliveryMinutes: 30 },
          reportDayparts: body.dayparts,
        },
      });
      // Saving the same again changes nothing and is not logged again.
      const again = await put({ ...body, expectedRevision: undefined });
      expect(again.statusCode).toBe(200);
      expect(await audits()).toHaveLength(1);
    });

    it('a manager may not change the labor target; the owner may', async () => {
      const refused = await put({ ...VALID, laborTargetBps: 3_000 }, 'manager');
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe('OWNER_ONLY');
      expect(await settings()).toEqual(OTHER_KEYS);
      const saved = await put({ ...VALID, laborTargetBps: 3_000 }, 'owner');
      expect(saved.statusCode, saved.body).toBe(200);
      expect(ReportTargetsSettingSchema.parse(saved.json())).toMatchObject({
        value: { laborTargetBps: 3_000 },
        canChangeLaborTarget: true,
      });
      // The Overview and the labor hourly report read the same key.
      const r = await overview('owner');
      expect(r.labor).toMatchObject({ targetBps: 3_000 });
      const hourly = await get('/v1/reports/labor/hourly?from=2026-11-09&to=2026-11-09', 'owner');
      expect(hourly.json<{ laborTargetBps: number }>().laborTargetBps).toBe(3_000);
    });

    it('refuses a save from a section someone else saved since', async () => {
      const loaded = await targets();
      expect((await put({ ...VALID, expectedRevision: loaded.revision })).statusCode).toBe(200);
      const stale = await put({
        ...VALID,
        lateDeliveryMinutes: 50,
        expectedRevision: loaded.revision,
      });
      expect(stale.statusCode, stale.body).toBe(409);
      const error = stale.json<{ error: { code: string; details: { section: string } } }>().error;
      expect(error.code).toBe('SETTINGS_CHANGED');
      expect(error.details.section).toBe('reportTargets');
      expect((await settings())['reportTargets']).toEqual({
        laborTargetBps: 2_600,
        lateDeliveryMinutes: 30,
      });
    });

    it('needs an idempotency key, and the reports right', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/v1/store-settings/report-targets',
        headers: staff.manager.headers,
        payload: VALID,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      expect((await put(VALID, 'cashier')).statusCode).toBe(403);
    });

    it('leaves GET /v1/store-settings as it was', async () => {
      const res = await get('/v1/store-settings');
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json<object>()).sort()).toEqual([
        'autoDispatch',
        'orderTexts',
        'routeSuggestions',
        'staffing',
      ]);
    });
  });
});
