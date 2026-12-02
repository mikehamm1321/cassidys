import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { Employee } from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { ROLE_PERMISSIONS, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import {
  loginWithPin,
  PINS,
  refreshLogins,
  seedStaff,
  staffHeaders,
  type StaffFixture,
} from './helpers/staff';

const baseUrl = testDatabaseBaseUrl();
if (baseUrl === undefined) {
  console.warn('[api] TEST_DATABASE_URL not set: skipping staff management tests');
}

interface ErrorBody {
  error: { code: string; message: string };
}

/**
 * The back office Staff tab (w9): change a person's role, bring someone back, and never
 * leave the shop without an active owner.
 */
describe.skipIf(baseUrl === undefined)('staff roles, reactivation and the last owner', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const clock = fakeClock('2026-11-10T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const code = (res: LightMyRequestResponse): string => res.json<ErrorBody>().error.code;
  const post = (url: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method: 'POST', url, headers, ...(payload === undefined ? {} : { payload }) });
  const auditOf = (action: string) =>
    db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'target_id', 'details'])
      .where('action', '=', action)
      .execute();
  const create = async (displayName: string, roleId: string, pin: string): Promise<Employee> => {
    const res = await post('/v1/staff', staff.owner.headers, { displayName, roleId, pin });
    expect(res.statusCode).toBe(201);
    return res.json<Employee>();
  };
  /** Let managers manage staff too, as an owner could by editing the roles table. */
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
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_staff_manage');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-staff-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'staff_api',
        name: 'Staff API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'staff_api' }),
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
    staff = await refreshLogins(app, staff);
  });

  it('changes a role (owner only, audited, takes effect on the next request)', async () => {
    const pat = await create('Pat', 'CASHIER', '6001');
    const patLogin = await loginWithPin(app, staff.deviceToken, '6001');
    const patHeaders = staffHeaders(patLogin.token, staff.deviceToken);

    expect(
      (await post(`/v1/staff/${pat.id}/role`, staff.manager.headers, { roleId: 'COOK' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await post(`/v1/staff/${pat.id}/role`, patHeaders, { roleId: 'OWNER' })).statusCode,
    ).toBe(403);
    const bad = await post(`/v1/staff/${pat.id}/role`, staff.owner.headers, { roleId: 'BOSS' });
    expect(bad.statusCode).toBe(400);
    const extra = await post(`/v1/staff/${pat.id}/role`, staff.owner.headers, {
      roleId: 'COOK',
      active: true,
    });
    expect(extra.statusCode).toBe(400);
    const missing = await post(`/v1/staff/${systemIdGen.next()}/role`, staff.owner.headers, {
      roleId: 'COOK',
    });
    expect(missing.statusCode).toBe(404);

    const changed = await post(`/v1/staff/${pat.id}/role`, staff.owner.headers, { roleId: 'COOK' });
    expect(changed.statusCode).toBe(200);
    expect(changed.json<Employee>()).toMatchObject({ id: pat.id, roleId: 'COOK', active: true });
    const session = await app.inject({
      method: 'GET',
      url: '/v1/auth/session',
      headers: patHeaders,
    });
    expect(session.json<{ permissions: string[] }>().permissions).toEqual(ROLE_PERMISSIONS.COOK);

    // The same role again changes nothing and leaves no second entry.
    const same = await post(`/v1/staff/${pat.id}/role`, staff.owner.headers, { roleId: 'COOK' });
    expect(same.statusCode).toBe(200);
    expect(await auditOf('STAFF_ROLE_CHANGED')).toEqual([
      {
        action: 'STAFF_ROLE_CHANGED',
        actor_employee_id: staff.owner.employeeId,
        target_id: pat.id,
        details: { from: 'CASHIER', to: 'COOK' },
      },
    ]);
  });

  it('refuses changing your own role', async () => {
    const self = await post(`/v1/staff/${staff.owner.employeeId}/role`, staff.owner.headers, {
      roleId: 'MANAGER',
    });
    expect(self.statusCode).toBe(409);
    expect(code(self)).toBe('CANNOT_CHANGE_OWN_ROLE');
  });

  it('reactivates with a new PIN that nobody active uses (owner only, audited)', async () => {
    const sam = await create('Sam', 'DRIVER', '6002');
    expect((await post(`/v1/staff/${sam.id}/deactivate`, staff.owner.headers)).statusCode).toBe(
      204,
    );

    expect(
      (await post(`/v1/staff/${sam.id}/reactivate`, staff.manager.headers, { pin: '6003' }))
        .statusCode,
    ).toBe(403);
    const noPin = await post(`/v1/staff/${sam.id}/reactivate`, staff.owner.headers, {});
    expect(noPin.statusCode).toBe(400);
    const short = await post(`/v1/staff/${sam.id}/reactivate`, staff.owner.headers, { pin: '12' });
    expect(short.statusCode).toBe(400);
    // The old PIN may belong to someone else by now; a returning person always gets a new one.
    const taken = await post(`/v1/staff/${sam.id}/reactivate`, staff.owner.headers, {
      pin: PINS.cashier,
    });
    expect(taken.statusCode).toBe(409);
    expect(code(taken)).toBe('PIN_IN_USE');
    expect(
      (
        await db
          .selectFrom('employees')
          .select('active')
          .where('id', '=', sam.id)
          .executeTakeFirstOrThrow()
      ).active,
    ).toBe(false);

    const back = await post(`/v1/staff/${sam.id}/reactivate`, staff.owner.headers, { pin: '6003' });
    expect(back.statusCode).toBe(204);
    const login = await loginWithPin(app, staff.deviceToken, '6003');
    expect(login.session.employee.id).toBe(sam.id);
    const old = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin: '6002' },
    });
    expect(code(old)).toBe('PIN_INVALID');

    const again = await post(`/v1/staff/${sam.id}/reactivate`, staff.owner.headers, {
      pin: '6004',
    });
    expect(again.statusCode).toBe(409);
    expect(code(again)).toBe('EMPLOYEE_ACTIVE');

    const audit = await auditOf('STAFF_REACTIVATED');
    expect(audit).toEqual([
      {
        action: 'STAFF_REACTIVATED',
        actor_employee_id: staff.owner.employeeId,
        target_id: sam.id,
        details: {},
      },
    ]);
    // Never the PIN, nor its hash, in the audit.
    expect(JSON.stringify(await db.selectFrom('audit_logs').selectAll().execute())).not.toMatch(
      /6003/,
    );
  });

  it('only an owner makes an owner or changes one, whoever else holds the staff right', async () => {
    await managersManageStaff(true);
    const manager = staff.manager.headers;
    const owner = staff.owner.employeeId;
    const cook = await create('Cory Cook', 'COOK', '777001');
    // Not a new owner, not a promotion to owner, not themselves.
    const made = await post('/v1/staff', manager, {
      displayName: 'New Owner',
      roleId: 'OWNER',
      pin: '777002',
    });
    expect([made.statusCode, code(made)]).toEqual([403, 'OWNER_ONLY']);
    const promoted = await post(`/v1/staff/${cook.id}/role`, manager, { roleId: 'OWNER' });
    expect([promoted.statusCode, code(promoted)]).toEqual([403, 'OWNER_ONLY']);
    // Not the owner's PIN (that would be signing in as the owner), role or status.
    const pin = await post(`/v1/staff/${owner}/pin`, manager, { pin: '777003' });
    expect([pin.statusCode, code(pin)]).toEqual([403, 'OWNER_ONLY']);
    const demoted = await post(`/v1/staff/${owner}/role`, manager, { roleId: 'CASHIER' });
    expect([demoted.statusCode, code(demoted)]).toEqual([403, 'OWNER_ONLY']);
    const off = await post(`/v1/staff/${owner}/deactivate`, manager);
    expect([off.statusCode, code(off)]).toEqual([403, 'OWNER_ONLY']);
    // Everyone else they may manage, and the owner still may do all of it.
    expect(
      (await post(`/v1/staff/${cook.id}/role`, manager, { roleId: 'DRIVER' })).statusCode,
    ).toBe(200);
    expect((await post(`/v1/staff/${cook.id}/pin`, manager, { pin: '777004' })).statusCode).toBe(
      204,
    );
    const second = await post('/v1/staff', staff.owner.headers, {
      displayName: 'Second Owner',
      roleId: 'OWNER',
      pin: '777005',
    });
    expect(second.statusCode).toBe(201);
    expect(
      (await post(`/v1/staff/${second.json<Employee>().id}/deactivate`, staff.owner.headers))
        .statusCode,
    ).toBe(204);
    await managersManageStaff(false);
  });

  it('never deactivates or demotes the last active owner (and never by a non-owner)', async () => {
    // Only owners manage staff by default, and nobody can deactivate or demote themselves;
    // but the owner may give STAFF_MANAGE to managers, so the hub checks this on its own.
    await managersManageStaff(true);
    try {
      const off = await post(
        `/v1/staff/${staff.owner.employeeId}/deactivate`,
        staff.manager.headers,
      );
      // Refused twice over: a non-owner never changes an owner (the lead's rule), and behind
      // that the shop keeps its last active owner.
      expect(off.statusCode).toBe(403);
      expect(code(off)).toBe('OWNER_ONLY');
      const down = await post(`/v1/staff/${staff.owner.employeeId}/role`, staff.manager.headers, {
        roleId: 'MANAGER',
      });
      expect(down.statusCode).toBe(403);
      expect(code(down)).toBe('OWNER_ONLY');
      const owner = await db
        .selectFrom('employees')
        .select(['active', 'role_id'])
        .where('id', '=', staff.owner.employeeId)
        .executeTakeFirstOrThrow();
      expect(owner).toEqual({ active: true, role_id: 'OWNER' });

      // With a second active owner, one of them may step down.
      const second = await create('Second Owner', 'OWNER', '6005');
      const demoted = await post(`/v1/staff/${second.id}/role`, staff.owner.headers, {
        roleId: 'MANAGER',
      });
      expect(demoted.statusCode).toBe(200);
      const promoted = await post(`/v1/staff/${second.id}/role`, staff.owner.headers, {
        roleId: 'OWNER',
      });
      expect(promoted.statusCode).toBe(200);
      const deactivated = await post(`/v1/staff/${second.id}/deactivate`, staff.owner.headers);
      expect(deactivated.statusCode).toBe(204);
      // An inactive owner does not count: the first owner is the last active one again.
      const lastAgain = await post(
        `/v1/staff/${staff.owner.employeeId}/deactivate`,
        staff.manager.headers,
      );
      expect(code(lastAgain)).toBe('OWNER_ONLY');
    } finally {
      await managersManageStaff(false);
    }
  });
});
