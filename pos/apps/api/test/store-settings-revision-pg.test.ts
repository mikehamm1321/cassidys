import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { StoreSettingsSchema, type StoreSettings } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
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

/**
 * Backlog 11: two managers with the same settings section open. Each section has its own
 * revision; a save sends the one it loaded and is refused (409 SETTINGS_CHANGED, nothing
 * written, nothing logged) when someone else saved that section in between. Checked under
 * the row lock: of two saves from the same revision at the same moment, exactly one lands.
 * Saving one section does not stale another. A save with no revision (a page opened before
 * the upgrade) is still accepted.
 */
const base = testDatabaseBaseUrl();

type Section = keyof StoreSettings;

interface Kind {
  section: Section;
  url: string;
  key: string;
  action: string;
  /** Two different values each manager might save. */
  first: Record<string, unknown>;
  second: Record<string, unknown>;
}

const KINDS: Kind[] = [
  {
    section: 'routeSuggestions',
    url: '/v1/store-settings/route-suggestions',
    key: 'routeSuggestions',
    action: 'ROUTE_SUGGESTION_SETTINGS_CHANGED',
    first: { enabled: true, maxStops: 2, maxSpreadMeters: 1_500, maxWaitMinutes: 4 },
    second: { enabled: false, maxStops: 3, maxSpreadMeters: 2_500, maxWaitMinutes: 8 },
  },
  {
    section: 'autoDispatch',
    url: '/v1/store-settings/auto-dispatch',
    key: 'autoDispatch',
    action: 'AUTO_DISPATCH_SETTINGS_CHANGED',
    first: { enabled: true, kitchenMinutes: 12, averageSpeedKmh: 25, minutesPerStop: 4 },
    second: { enabled: false, kitchenMinutes: 18, averageSpeedKmh: 35, minutesPerStop: 2 },
  },
  {
    section: 'staffing',
    url: '/v1/store-settings/staffing',
    key: 'staffing',
    action: 'STAFFING_SETTINGS_CHANGED',
    first: { ordersPerPersonHour: 10, minimumStaff: 3, weeksOfHistory: 4 },
    second: { ordersPerPersonHour: 6, minimumStaff: 2, weeksOfHistory: 8 },
  },
  {
    section: 'orderTexts',
    url: '/v1/store-settings/order-texts',
    key: 'customerMessages',
    action: 'ORDER_TEXTS_SETTINGS_CHANGED',
    // The owner switches them on; the manager (who may only switch off) answers with off.
    first: { enabled: true },
    second: { enabled: false },
  },
];

describe.skipIf(!base)('shop settings: a save from a stale section is refused', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-15T19:00:00Z');
  const location = systemIdGen.next();
  let keyCounter = 0;
  const nextKey = () => `settings-revision-${String((keyCounter += 1))}`;

  // Two sessions: the owner in the office, a manager at the counter.
  const owner = () => staff.owner.headers;
  const manager = () => staff.manager.headers;
  const put = (kind: Kind, headers: Record<string, string>, body: Record<string, unknown>) =>
    app.inject({
      method: 'PUT',
      url: kind.url,
      headers: { ...headers, 'idempotency-key': nextKey() },
      payload: body,
    });
  const load = async (headers: Record<string, string>): Promise<StoreSettings> => {
    const res = await app.inject({ method: 'GET', url: '/v1/store-settings', headers });
    expect(res.statusCode, res.body).toBe(200);
    return StoreSettingsSchema.parse(res.json());
  };
  const revisionOf = (settings: StoreSettings, section: Section): string => {
    const shown = settings[section];
    if (shown === undefined) throw new Error(`${section} not shown`);
    return shown.revision;
  };
  const stored = async (key: string) =>
    (
      await db
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', location)
        .executeTakeFirstOrThrow()
    ).settings[key];
  const auditCount = async (action: string) =>
    (await db.selectFrom('audit_logs').select('id').where('action', '=', action).execute()).length;
  const errorOf = (res: { json: () => unknown }) =>
    (res.json() as { error: { code: string; details: Record<string, unknown> } }).error;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(
        base ?? '',
        'cassidys_test_api_store_settings_revision',
      ),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'store_settings_revision',
        name: 'Store settings revision',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'store_settings_revision' }),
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
      .set({ settings: JSON.stringify({ onlineOrderingPaused: false }) })
      .where('id', '=', location)
      .execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  describe.each(KINDS)('$section', (kind) => {
    it('the second of two people who loaded the same section is refused; nothing of theirs is written', async () => {
      const ownerView = await load(owner());
      const managerView = await load(manager());
      expect(revisionOf(managerView, kind.section)).toBe(revisionOf(ownerView, kind.section));
      const audits = await auditCount(kind.action);

      const firstSave = await put(kind, owner(), {
        ...kind.first,
        expectedRevision: revisionOf(ownerView, kind.section),
      });
      expect(firstSave.statusCode, firstSave.body).toBe(200);
      const afterFirst = StoreSettingsSchema.parse(firstSave.json());
      expect(revisionOf(afterFirst, kind.section)).not.toBe(revisionOf(ownerView, kind.section));

      const stale = await put(kind, manager(), {
        ...kind.second,
        expectedRevision: revisionOf(managerView, kind.section),
      });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(errorOf(stale).code).toBe('SETTINGS_CHANGED');
      expect(errorOf(stale).details).toEqual({
        section: kind.section,
        actualRevision: revisionOf(afterFirst, kind.section),
      });
      expect(await stored(kind.key)).toEqual(kind.first);
      expect(await auditCount(kind.action)).toBe(audits + 1);

      // Reloaded: the manager sees the owner's change and may make theirs.
      const reloaded = await load(manager());
      expect(revisionOf(reloaded, kind.section)).toBe(revisionOf(afterFirst, kind.section));
      const again = await put(kind, manager(), {
        ...kind.second,
        expectedRevision: revisionOf(reloaded, kind.section),
      });
      expect(again.statusCode, again.body).toBe(200);
      expect(await stored(kind.key)).toEqual(kind.second);
    });

    it('two saves from the same revision at the same moment: exactly one lands', async () => {
      const view = await load(owner());
      const revision = revisionOf(view, kind.section);
      const results = await Promise.all([
        put(kind, owner(), { ...kind.first, expectedRevision: revision }),
        put(kind, manager(), { ...kind.second, expectedRevision: revision }),
      ]);
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes).toEqual([200, 409]);
      const winner = results.find((r) => r.statusCode === 200);
      const won = winner === results[0] ? kind.first : kind.second;
      expect(await stored(kind.key)).toEqual(won);
    });

    it('the revision a save answers with is the one the next save needs', async () => {
      const view = await load(owner());
      const one = await put(kind, owner(), {
        ...kind.first,
        expectedRevision: revisionOf(view, kind.section),
      });
      expect(one.statusCode, one.body).toBe(200);
      const two = await put(kind, owner(), {
        ...kind.second,
        expectedRevision: revisionOf(StoreSettingsSchema.parse(one.json()), kind.section),
      });
      expect(two.statusCode, two.body).toBe(200);
    });

    it('a save with no revision (a page opened before the upgrade) is still accepted', async () => {
      await load(owner());
      const old = await put(kind, owner(), kind.first);
      expect(old.statusCode, old.body).toBe(200);
      expect(await stored(kind.key)).toEqual(kind.first);
    });
  });

  it('saving one section does not make another one stale', async () => {
    const view = await load(owner());
    const route = KINDS[0];
    const staffing = KINDS[2];
    if (route === undefined || staffing === undefined) throw new Error('kinds');
    const a = await put(route, owner(), {
      ...route.first,
      expectedRevision: revisionOf(view, 'routeSuggestions'),
    });
    expect(a.statusCode, a.body).toBe(200);
    const b = await put(staffing, manager(), {
      ...staffing.first,
      expectedRevision: revisionOf(view, 'staffing'),
    });
    expect(b.statusCode, b.body).toBe(200);
  });

  it('a change written to the key by anything else also counts as a change', async () => {
    const view = await load(owner());
    const staffing = KINDS[2];
    if (staffing === undefined) throw new Error('kinds');
    await db
      .updateTable('locations')
      .set({
        settings: JSON.stringify({
          onlineOrderingPaused: false,
          staffing: { ordersPerPersonHour: 9, minimumStaff: 1, weeksOfHistory: 2 },
        }),
      })
      .where('id', '=', location)
      .execute();
    const res = await put(staffing, owner(), {
      ...staffing.first,
      expectedRevision: revisionOf(view, 'staffing'),
    });
    expect(res.statusCode, res.body).toBe(409);
  });

  it('a revision that is not text is refused as a bad field', async () => {
    const staffing = KINDS[2];
    if (staffing === undefined) throw new Error('kinds');
    const res = await put(staffing, owner(), { ...staffing.first, expectedRevision: 7 });
    expect(res.statusCode).toBe(400);
  });
});
