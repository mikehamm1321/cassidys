import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AuditLogPageSchema, StoreSettingsSchema } from '@cassidys/contracts';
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

/**
 * "Owner only" means the OWNER role, not STAFF_MANAGE: the owner may hand STAFF_MANAGE to
 * another role, and that must not hand over switching call transcripts or order texts on, or
 * reading the owner's own audit entries. Here the manager role is given STAFF_MANAGE (it
 * already holds CUSTOMER_PRIVACY) and is still refused; it may still switch both off.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('owner-only decisions follow the OWNER role, not STAFF_MANAGE', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-11T19:00:00Z');
  const location = systemIdGen.next();
  const ownerEntry = systemIdGen.next();
  let key = 0;

  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;
  const transcripts = (payload: object, headers: Record<string, string>) =>
    app.inject({ method: 'PUT', url: '/v1/ai-transcripts/settings', headers, payload });
  const texts = (payload: object, headers: Record<string, string>) =>
    app.inject({
      method: 'PUT',
      url: '/v1/store-settings/order-texts',
      headers: { ...headers, 'idempotency-key': `owner-only-${String(++key)}` },
      payload,
    });
  const auditList = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/v1/audit?from=2026-11-11&to=2026-11-11', headers });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_owner_only_role'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'owner_only_role',
        name: 'Owner only',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'owner_only_role' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    // The owner hands STAFF_MANAGE to the manager role (rights are read on every request).
    await sql`UPDATE roles SET permissions = permissions || '["STAFF_MANAGE"]'::jsonb
      WHERE id = 'MANAGER' AND NOT permissions ? 'STAFF_MANAGE'`.execute(db);
    // An entry about staff: owner only.
    await db
      .insertInto('audit_logs')
      .values({
        id: ownerEntry,
        location_id: location,
        occurred_at: clock.now(),
        actor_employee_id: staff.owner.employeeId,
        device_id: staff.deviceId,
        action: 'EMPLOYEE_PIN_RESET',
        target_type: 'employee',
        target_id: staff.cashier.employeeId,
        reason: null,
        details: JSON.stringify({}),
        request_id: 'seed',
      })
      .execute();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('the manager role now holds STAFF_MANAGE and CUSTOMER_PRIVACY', async () => {
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    expect(role.permissions).toEqual(expect.arrayContaining(['STAFF_MANAGE', 'CUSTOMER_PRIVACY']));
  });

  it('call transcripts: refused switching on, allowed switching off; the owner does both', async () => {
    const m = staff.manager.headers;
    const on = await transcripts({ enabled: true, retentionDays: 30 }, m);
    expect([on.statusCode, code(on)]).toEqual([403, 'OWNER_ONLY']);
    const owner = await transcripts({ enabled: true, retentionDays: 30 }, staff.owner.headers);
    expect(owner.statusCode, owner.body).toBe(200);
    const longer = await transcripts({ enabled: true, retentionDays: 60 }, m);
    expect([longer.statusCode, code(longer)]).toEqual([403, 'OWNER_ONLY']);
    const off = await transcripts({ enabled: false, retentionDays: 30 }, m);
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ enabled: false, retentionDays: 30 });
    const ownerLonger = await transcripts(
      { enabled: true, retentionDays: 60 },
      staff.owner.headers,
    );
    expect(ownerLonger.json()).toEqual({ enabled: true, retentionDays: 60 });
  });

  it('order texts: refused switching on, allowed switching off; the owner does both', async () => {
    const m = staff.manager.headers;
    const shown = await app.inject({ method: 'GET', url: '/v1/store-settings', headers: m });
    expect(StoreSettingsSchema.parse(shown.json()).orderTexts?.canSwitchOn).toBe(false);
    const on = await texts({ enabled: true }, m);
    expect([on.statusCode, code(on)]).toEqual([403, 'OWNER_ONLY']);
    const owner = await texts({ enabled: true }, staff.owner.headers);
    expect(owner.statusCode, owner.body).toBe(200);
    const off = await texts({ enabled: false }, m);
    expect(off.statusCode, off.body).toBe(200);
    const ownerShown = await app.inject({
      method: 'GET',
      url: '/v1/store-settings',
      headers: staff.owner.headers,
    });
    expect(StoreSettingsSchema.parse(ownerShown.json()).orderTexts?.canSwitchOn).toBe(true);
  });

  it('the audit log: owner-only entries stay hidden from the manager, shown to the owner', async () => {
    const list = await auditList(staff.manager.headers);
    expect(list.statusCode, list.body).toBe(200);
    const ids = AuditLogPageSchema.parse(list.json()).entries.map((e) => e.id);
    expect(ids).not.toContain(ownerEntry);
    expect(ids.length).toBeGreaterThan(0); // the settings changes above are listed
    const one = await app.inject({
      method: 'GET',
      url: `/v1/audit/${ownerEntry}`,
      headers: staff.manager.headers,
    });
    expect(one.statusCode).toBe(404);
    const ownerList = AuditLogPageSchema.parse((await auditList(staff.owner.headers)).json());
    expect(ownerList.entries.map((e) => e.id)).toContain(ownerEntry);
    const ownerOne = await app.inject({
      method: 'GET',
      url: `/v1/audit/${ownerEntry}`,
      headers: staff.owner.headers,
    });
    expect(ownerOne.statusCode, ownerOne.body).toBe(200);
  });
});
