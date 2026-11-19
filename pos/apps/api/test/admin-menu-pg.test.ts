import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping admin menu route tests');
}

describe.skipIf(baseUrl === undefined)('admin menu routes against Postgres', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const inject = (opts: InjectOptions & { headers?: Record<string, string> }) =>
    app.inject({ ...opts, headers: { ...staff.owner.headers, ...opts.headers } });
  const locationId = systemIdGen.next();
  const doc = () => placeholderMenuInput(locationId);

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_admin');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-admin-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'admin_menu',
        name: 'Admin Menu',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({ config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'admin_menu' }), db });
    await app.ready();
    staff = await seedStaff(db, app, locationId);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('needs a signed-in employee with the right permission', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/admin/menu/draft' })).statusCode).toBe(401);
    const cashier = await app.inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      headers: staff.cashier.headers,
      payload: { document: doc() },
    });
    expect(cashier.statusCode).toBe(403);
    expect(cashier.json<{ error: { code: string; details: unknown } }>().error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'MENU_EDIT' },
    });
    const managerPublish = await app.inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { ...staff.manager.headers, 'idempotency-key': 'pub-m' },
      payload: { expectedRevision: 1 },
    });
    expect(managerPublish.statusCode).toBe(409); // allowed (MENU_PUBLISH), just nothing to publish yet
  });

  it('has no draft, no menu, and no versions to begin with', async () => {
    expect((await inject({ method: 'GET', url: '/v1/admin/menu/draft' })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: '/v1/menu' })).statusCode).toBe(503);
    expect((await inject({ method: 'GET', url: '/v1/admin/menu/versions' })).json()).toEqual({
      versions: [],
    });
    const publish = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-0' },
      payload: { expectedRevision: 1 },
    });
    expect(publish.statusCode).toBe(409);
    expect(publish.json<{ error: { code: string } }>().error.code).toBe('NO_DRAFT');
  });

  it('refuses a publish that does not say which draft revision was reviewed', async () => {
    for (const [key, payload] of [
      ['pub-norev-1', {}],
      ['pub-norev-2', { notes: 'no revision' }],
      ['pub-norev-3', { expectedRevision: 0 }],
      ['pub-norev-4', { expectedRevision: 1, extra: true }],
    ] as const) {
      const res = await inject({
        method: 'POST',
        url: '/v1/admin/menu/publish',
        headers: { 'idempotency-key': key },
        payload,
      });
      expect(res.statusCode, key).toBe(400);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('rejects an invalid draft with every issue and a path', async () => {
    const bad = doc();
    bad.items[0]!.categoryId = 'nope';
    const res = await inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      payload: { document: bad },
    });
    expect(res.statusCode).toBe(422);
    const body = res.json<{
      error: { code: string; details: { issues: { path: string; message: string }[] } };
    }>();
    expect(body.error.code).toBe('MENU_INVALID');
    expect(body.error.details.issues[0]).toMatchObject({ path: 'items.0.categoryId' });
  });

  it('saves a draft, guards revisions, publishes versions and serves the latest', async () => {
    const first = await inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      payload: { document: doc() },
    });
    expect(first.statusCode).toBe(201);
    expect(first.json<{ revision: number }>().revision).toBe(1);

    const stale = await inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      payload: { document: doc(), expectedRevision: 5 },
    });
    expect(stale.statusCode).toBe(409);
    expect(
      stale.json<{ error: { code: string; details: { actualRevision: number } } }>().error,
    ).toMatchObject({ code: 'DRAFT_CONFLICT', details: { actualRevision: 1 } });

    const second = await inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      payload: { document: { ...doc(), name: 'v2 draft' }, expectedRevision: 1 },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<{ revision: number }>().revision).toBe(2);

    const publish = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-1' },
      payload: { notes: 'first publish', expectedRevision: 2 },
    });
    expect(publish.statusCode).toBe(201);
    const { menuVersionId, version } = publish.json<{ menuVersionId: string; version: number }>();
    expect(version).toBe(1);

    // Same key replays; no second version is created.
    const replay = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-1' },
      payload: { notes: 'first publish', expectedRevision: 2 },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json<{ menuVersionId: string }>().menuVersionId).toBe(menuVersionId);

    const menu = await inject({ method: 'GET', url: '/v1/menu' });
    expect(menu.json<{ menuVersionId: string; document: { name?: string } }>()).toMatchObject({
      menuVersionId,
      document: { name: 'v2 draft' },
    });

    const again = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-2' },
      payload: { expectedRevision: 2 },
    });
    expect(again.json<{ version: number }>().version).toBe(2);
    const versions = await inject({ method: 'GET', url: '/v1/admin/menu/versions' });
    expect(
      versions
        .json<{ versions: { version: number; notes: string | null }[] }>()
        .versions.map((v) => [v.version, v.notes]),
    ).toEqual([
      [2, null],
      [1, 'first publish'],
    ]);

    const byId = await inject({
      method: 'GET',
      url: `/v1/admin/menu/versions/${menuVersionId}`,
    });
    expect(byId.json<{ version: number }>().version).toBe(1);
    expect(
      (await inject({ method: 'GET', url: '/v1/admin/menu/versions/not-a-uuid' })).statusCode,
    ).toBe(400);

    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'target_id'])
      .where('location_id', '=', locationId)
      .execute();
    expect(audit.map((a) => a.action)).toEqual(['MENU_PUBLISHED', 'MENU_PUBLISHED']);
  });

  it('does not publish a draft another manager saved after the publisher reviewed it', async () => {
    // Manager A (the owner's session) opens the Changes tab.
    const reviewed = (await inject({ method: 'GET', url: '/v1/admin/menu/draft' })).json<{
      revision: number;
    }>().revision;
    // Manager B, in another session, saves new prices.
    const bSave = await app.inject({
      method: 'PUT',
      url: '/v1/admin/menu/draft',
      headers: staff.manager.headers,
      payload: { document: { ...doc(), name: 'B prices' }, expectedRevision: reviewed },
    });
    expect(bSave.statusCode).toBe(200);
    const bRevision = bSave.json<{ revision: number }>().revision;
    expect(bRevision).toBe(reviewed + 1);
    const versionsBefore = await db
      .selectFrom('menu_versions')
      .select('id')
      .where('location_id', '=', locationId)
      .execute();

    // A presses Publish for what A reviewed: refused, nothing published or audited.
    const stale = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-stale-a' },
      payload: { notes: 'A reviewed this', expectedRevision: reviewed },
    });
    expect(stale.statusCode).toBe(409);
    expect(
      stale.json<{
        error: { code: string; details: { expectedRevision: number; actualRevision: number } };
      }>().error,
    ).toMatchObject({
      code: 'DRAFT_CHANGED',
      details: { expectedRevision: reviewed, actualRevision: bRevision },
    });
    const versionsAfter = await db
      .selectFrom('menu_versions')
      .select('id')
      .where('location_id', '=', locationId)
      .execute();
    expect(versionsAfter).toHaveLength(versionsBefore.length);
    expect((await inject({ method: 'GET', url: '/v1/menu' })).json()).not.toMatchObject({
      document: { name: 'B prices' },
    });

    // A reloads, sees B's draft, and publishes that revision.
    const fresh = await inject({
      method: 'POST',
      url: '/v1/admin/menu/publish',
      headers: { 'idempotency-key': 'pub-fresh-a' },
      payload: { expectedRevision: bRevision },
    });
    expect(fresh.statusCode).toBe(201);
    expect((await inject({ method: 'GET', url: '/v1/menu' })).json()).toMatchObject({
      document: { name: 'B prices' },
    });
  });

  it('refuses to publish a removed item id coming back for a new item (A9-02)', async () => {
    const base = doc();
    const special = { ...structuredClone(base.items[0]!), id: 'friday_special', name: 'Special' };
    let n = 0;
    const saveAndPublish = async (items: typeof base.items) => {
      const current = (await inject({ method: 'GET', url: '/v1/admin/menu/draft' })).json<{
        revision: number;
      }>().revision;
      const saved = await inject({
        method: 'PUT',
        url: '/v1/admin/menu/draft',
        payload: { document: { ...base, items }, expectedRevision: current },
      });
      expect(saved.statusCode).toBe(200); // a draft may hold anything; only publishing checks
      n += 1;
      return inject({
        method: 'POST',
        url: '/v1/admin/menu/publish',
        headers: { 'idempotency-key': `pub-reuse-${String(n)}` },
        payload: { expectedRevision: saved.json<{ revision: number }>().revision },
      });
    };
    expect((await saveAndPublish([...base.items, special])).statusCode).toBe(201);
    expect((await saveAndPublish([...base.items, special])).statusCode).toBe(201); // same ids
    expect((await saveAndPublish(base.items)).statusCode).toBe(201); // special removed
    const before = await db
      .selectFrom('menu_versions')
      .select('id')
      .where('location_id', '=', locationId)
      .execute();

    const reused = await saveAndPublish([...base.items, { ...special, name: 'New thing' }]);
    expect(reused.statusCode).toBe(422);
    const error = reused.json<{
      error: {
        code: string;
        message: string;
        details: { itemIds: string[]; issues: { path: string }[] };
      };
    }>().error;
    expect(error).toMatchObject({
      code: 'MENU_ID_REUSED',
      details: {
        itemIds: ['friday_special'],
        issues: [{ path: `items.${String(base.items.length)}.id` }],
      },
    });
    expect(error.message).toBe(
      'These ids were used before for items that were removed: friday_special. Give the new items new ids.',
    );
    const after = await db
      .selectFrom('menu_versions')
      .select('id')
      .where('location_id', '=', locationId)
      .execute();
    expect(after).toHaveLength(before.length);

    const renamed = await saveAndPublish([...base.items, { ...special, id: 'new_thing' }]);
    expect(renamed.statusCode).toBe(201);
  });
});
