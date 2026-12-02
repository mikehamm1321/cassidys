import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { Employee } from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { ROLE_PERMISSIONS, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping staff rename tests');
}

interface ErrorBody {
  error: { code: string; message: string };
}

/** Fixing a person's name from the Staff tab (w13). */
describe.skipIf(baseUrl === undefined)('renaming staff', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const clock = fakeClock('2026-11-10T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const code = (res: LightMyRequestResponse): string => res.json<ErrorBody>().error.code;
  const rename = (id: string, headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url: `/v1/staff/${id}/name`, headers, payload });
  const row = (id: string) =>
    db
      .selectFrom('employees')
      .select(['display_name', 'pin_hash'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  /** The audit log is append-only: each test sees only the renames since it started. */
  let seen = 0;
  const allRenames = () =>
    db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'target_id', 'details'])
      .where('action', '=', 'STAFF_RENAMED')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute();
  const renames = async () => (await allRenames()).slice(seen);
  const managersManageStaff = async (on: boolean) => {
    const permissions = on
      ? [...ROLE_PERMISSIONS.MANAGER, 'STAFF_MANAGE']
      : [...ROLE_PERMISSIONS.MANAGER];
    await db
      .updateTable('roles')
      .set({ permissions: JSON.stringify(permissions) })
      .where('id', '=', 'MANAGER')
      .execute();
  };

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_staff_rename');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-rename-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'staff_rename',
        name: 'Staff rename',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'staff_rename' }),
      db,
      clock,
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  beforeEach(async () => {
    seen = (await allRenames()).length;
    staff = await refreshLogins(app, staff);
  });

  it('renames (trimmed, audited with the old and new name) and leaves the PIN alone', async () => {
    const cashier = staff.cashier.employeeId;
    const before = await row(cashier);
    const res = await rename(cashier, staff.owner.headers, { displayName: '  Casey Jones  ' });
    expect(res.statusCode).toBe(200);
    expect(res.json<Employee>()).toMatchObject({
      id: cashier,
      displayName: 'Casey Jones',
      roleId: 'CASHIER',
      active: true,
    });
    const after = await row(cashier);
    expect(after.display_name).toBe('Casey Jones');
    expect(after.pin_hash).toBe(before.pin_hash);
    expect(await renames()).toEqual([
      {
        actor_employee_id: staff.owner.employeeId,
        target_id: cashier,
        details: { from: 'Cashier', to: 'Casey Jones' },
      },
    ]);
    // Their session and their PIN still work: a rename signs nobody out.
    const session = await app.inject({
      method: 'GET',
      url: '/v1/auth/session',
      headers: staff.cashier.headers,
    });
    expect(session.statusCode).toBe(200);
    const login = await loginWithPin(app, staff.deviceToken, staff.cashier.pin);
    expect(login.session.employee).toMatchObject({ id: cashier, displayName: 'Casey Jones' });

    // The same name again changes nothing and leaves no second entry.
    const same = await rename(cashier, staff.owner.headers, { displayName: 'Casey Jones' });
    expect(same.statusCode).toBe(200);
    expect(await renames()).toHaveLength(1);
  });

  it('takes 1 to 60 characters after trimming, and nothing but the name', async () => {
    const cashier = staff.cashier.employeeId;
    for (const displayName of ['', '   ', 'x'.repeat(61), 42]) {
      const bad = await rename(cashier, staff.owner.headers, { displayName });
      expect(bad.statusCode).toBe(400);
      expect(code(bad)).toBe('VALIDATION_FAILED');
    }
    expect((await rename(cashier, staff.owner.headers, {})).statusCode).toBe(400);
    // A PIN is never part of a rename: the body is strict.
    const withPin = await rename(cashier, staff.owner.headers, { displayName: 'Cas', pin: '9999' });
    expect(withPin.statusCode).toBe(400);
    const long = 'y'.repeat(60);
    const ok = await rename(cashier, staff.owner.headers, { displayName: `  ${long} ` });
    expect(ok.statusCode).toBe(200);
    expect((await row(cashier)).display_name).toBe(long);
    const missing = await rename(systemIdGen.next(), staff.owner.headers, {
      displayName: 'Nobody',
    });
    expect(missing.statusCode).toBe(404);
    // Nothing about PINs in the audit.
    expect(JSON.stringify(await renames())).not.toMatch(/pin/i);
  });

  it('needs the staff right, and only an owner renames an owner', async () => {
    const owner = staff.owner.employeeId;
    const cashier = staff.cashier.employeeId;
    // Without STAFF_MANAGE: not even yourself.
    const noRight = await rename(cashier, staff.manager.headers, { displayName: 'Nope' });
    expect(noRight.statusCode).toBe(403);
    const selfNoRight = await rename(cashier, staff.cashier.headers, { displayName: 'Me' });
    expect(selfNoRight.statusCode).toBe(403);

    await managersManageStaff(true);
    try {
      const manager = staff.manager.headers;
      const ownerName = (await row(owner)).display_name;
      const refused = await rename(owner, manager, { displayName: 'Not The Owner' });
      expect([refused.statusCode, code(refused)]).toEqual([403, 'OWNER_ONLY']);
      expect((await row(owner)).display_name).toBe(ownerName);
      expect((await rename(cashier, manager, { displayName: 'Cashier Two' })).statusCode).toBe(200);
      // You may rename yourself.
      const self = await rename(staff.manager.employeeId, manager, { displayName: 'Mo' });
      expect(self.statusCode).toBe(200);
      expect(self.json<Employee>().displayName).toBe('Mo');
    } finally {
      await managersManageStaff(false);
    }
    const ownerSelf = await rename(owner, staff.owner.headers, { displayName: 'Cass' });
    expect(ownerSelf.statusCode).toBe(200);
    expect((await renames()).map((r) => r.target_id)).toEqual([
      cashier,
      staff.manager.employeeId,
      owner,
    ]);
  });
});
