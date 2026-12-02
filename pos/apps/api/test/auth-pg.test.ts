import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type {
  Employee,
  ManagerOverrideResponse,
  PairingCodeResponse,
  PinLoginResponse,
  RegisterDeviceResponse,
} from '@cassidys/contracts';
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
  console.warn('[api] TEST_DATABASE_URL not set: skipping auth route tests');
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe.skipIf(baseUrl === undefined)('staff auth, devices and permissions (M3-T02)', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const code = (res: LightMyRequestResponse): string => res.json<ErrorBody>().error.code;

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_auth');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-auth-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'auth_api',
        name: 'Auth API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'auth_api',
        SESSION_IDLE_SECONDS: '120',
      }),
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
  // Tests advance the fake clock past the idle timeout; start each one signed in afresh.
  beforeEach(async () => {
    staff = await refreshLogins(app, staff);
  });

  it('seeds roles that match the domain defaults', async () => {
    const rows = await db.selectFrom('roles').select(['id', 'permissions']).execute();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.permissions]));
    expect(byId).toEqual(ROLE_PERMISSIONS);
  });

  it('pairs a device with a single-use code from a manager', async () => {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode: '000000', name: 'Rogue' },
    });
    expect(bad.statusCode).toBe(401);
    expect(code(bad)).toBe('PAIRING_CODE_INVALID');

    const denied = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.cashier.headers,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<ErrorBody>().error).toMatchObject({
      code: 'PERMISSION_DENIED',
      details: { permission: 'DEVICE_REGISTER' },
    });

    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.manager.headers,
    });
    expect(issued.statusCode).toBe(201);
    const { pairingCode } = issued.json<PairingCodeResponse>();
    expect(pairingCode).toMatch(/^\d{6}$/);

    const registered = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Counter 2', kind: 'TERMINAL' },
    });
    expect(registered.statusCode).toBe(201);
    const body = registered.json<RegisterDeviceResponse>();
    expect(body.deviceToken.length).toBeGreaterThan(32);
    expect(body.device.name).toBe('Counter 2');

    const reuse = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Again' },
    });
    expect(reuse.statusCode).toBe(401);

    const devices = await app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: staff.owner.headers,
    });
    expect(devices.json<{ devices: { name: string }[] }>().devices.map((d) => d.name)).toEqual([
      'Test terminal',
      'Counter 2',
    ]);
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('location_id', '=', locationId)
      .execute();
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['PAIRING_CODE_ISSUED', 'DEVICE_REGISTERED']),
    );
  });

  it('refuses login without a paired device and locks a device after repeated wrong PINs', async () => {
    const noDevice = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      payload: { pin: PINS.owner },
    });
    expect(noDevice.statusCode).toBe(401);
    expect(code(noDevice)).toBe('DEVICE_TOKEN_REQUIRED');
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': 'not-a-real-token' },
      payload: { pin: PINS.owner },
    });
    expect(code(unknown)).toBe('DEVICE_UNKNOWN');

    // A second terminal, so the lockout does not disturb the shared fixture device.
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.owner.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Lockout probe' },
    });
    const probeToken = reg.json<RegisterDeviceResponse>().deviceToken;
    const attempt = (pin: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/pin',
        headers: { 'x-device-token': probeToken },
        payload: { pin },
      });

    for (let i = 0; i < 4; i++) {
      const res = await attempt('9999');
      expect(res.statusCode).toBe(401);
      expect(code(res)).toBe('PIN_INVALID');
    }
    const fifth = await attempt('9999');
    expect(fifth.statusCode).toBe(423);
    expect(fifth.json<ErrorBody>().error).toMatchObject({
      code: 'DEVICE_LOCKED',
      details: { retryAfterSeconds: 300 },
    });
    // Even the right PIN is refused while locked.
    const rightButLocked = await attempt(PINS.owner);
    expect(rightButLocked.statusCode).toBe(423);
    clock.advanceSeconds(301);
    const afterLock = await attempt(PINS.owner);
    expect(afterLock.statusCode).toBe(201);
    expect(afterLock.json<PinLoginResponse>().session.employee.roleId).toBe('OWNER');
    const audit = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('action', '=', 'DEVICE_LOCKED')
      .execute();
    expect(audit.length).toBe(1);
  });

  it('issues sessions with the role permissions, slides the idle window, and expires them', async () => {
    const login = await loginWithPin(app, staff.deviceToken, PINS.cashier);
    expect(login.session.permissions).toEqual(ROLE_PERMISSIONS.CASHIER);
    expect(login.session.idleTimeoutSeconds).toBe(120);
    const headers = staffHeaders(login.token, staff.deviceToken);

    const me = await app.inject({ method: 'GET', url: '/v1/auth/session', headers });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ employee: { roleId: string } }>().employee.roleId).toBe('CASHIER');

    clock.advanceSeconds(100);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session', headers })).statusCode).toBe(
      200,
    );
    clock.advanceSeconds(100); // 200 s since login but only 100 s since the last request
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session', headers })).statusCode).toBe(
      200,
    );
    clock.advanceSeconds(121);
    const expired = await app.inject({ method: 'GET', url: '/v1/auth/session', headers });
    expect(expired.statusCode).toBe(401);
    expect(code(expired)).toBe('SESSION_EXPIRED');

    const again = await loginWithPin(app, staff.deviceToken, PINS.cashier);
    const h2 = staffHeaders(again.token, staff.deviceToken);
    expect(
      (await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: h2 })).statusCode,
    ).toBe(204);
    const afterLogout = await app.inject({ method: 'GET', url: '/v1/auth/session', headers: h2 });
    expect(code(afterLogout)).toBe('SESSION_REVOKED');

    const garbage = await app.inject({
      method: 'GET',
      url: '/v1/auth/session',
      headers: staffHeaders('nope', staff.deviceToken),
    });
    expect(code(garbage)).toBe('SESSION_INVALID');
    const none = await app.inject({ method: 'GET', url: '/v1/auth/session' });
    expect(code(none)).toBe('UNAUTHENTICATED');

    const picker = await app.inject({
      method: 'GET',
      url: '/v1/auth/employees',
      headers: { 'x-device-token': staff.deviceToken },
    });
    const employees = picker.json<{ employees: Record<string, unknown>[] }>().employees;
    expect(employees.map((e) => e['displayName'])).toEqual(['Cashier', 'Manager', 'Owner']);
    expect(employees.every((e) => !('pinHash' in e))).toBe(true);
  });

  it('lets a manager approve an override with a second PIN, and logs it', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: { pin: PINS.manager, permission: 'REFUND', reason: 'cold pizza' },
    });
    expect(ok.statusCode).toBe(201);
    const body = ok.json<ManagerOverrideResponse>();
    expect(body.approvedBy.roleId).toBe('MANAGER');
    expect(body.permission).toBe('REFUND');

    const self = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: { pin: PINS.cashier, permission: 'REFUND', reason: 'trying' },
    });
    expect(self.statusCode).toBe(403);
    expect(code(self)).toBe('OVERRIDE_DENIED');

    const wrong = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: { pin: '0000', permission: 'REFUND', reason: 'guess' },
    });
    expect(wrong.statusCode).toBe(401);

    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'reason'])
      .where('action', '=', 'MANAGER_OVERRIDE')
      .execute();
    expect(audit).toEqual([
      {
        action: 'MANAGER_OVERRIDE',
        actor_employee_id: staff.manager.employeeId,
        reason: 'cold pizza',
      },
    ]);
  });

  it('lets only the owner manage staff; PINs stay unique; deactivation ends sessions', async () => {
    const asManager = await app.inject({
      method: 'POST',
      url: '/v1/staff',
      headers: staff.manager.headers,
      payload: { displayName: 'New Cook', roleId: 'COOK', pin: '4444' },
    });
    expect(asManager.statusCode).toBe(403);

    const dup = await app.inject({
      method: 'POST',
      url: '/v1/staff',
      headers: staff.owner.headers,
      payload: { displayName: 'New Cook', roleId: 'COOK', pin: PINS.cashier },
    });
    expect(dup.statusCode).toBe(409);
    expect(code(dup)).toBe('PIN_IN_USE');

    const created = await app.inject({
      method: 'POST',
      url: '/v1/staff',
      headers: staff.owner.headers,
      payload: { displayName: 'New Cook', roleId: 'COOK', pin: '4444' },
    });
    expect(created.statusCode).toBe(201);
    const cook = created.json<Employee>();
    expect(cook).toMatchObject({ displayName: 'New Cook', roleId: 'COOK', active: true });

    const cookLogin = await loginWithPin(app, staff.deviceToken, '4444');
    expect(cookLogin.session.permissions).toEqual(ROLE_PERMISSIONS.COOK);
    const cookHeaders = staffHeaders(cookLogin.token, staff.deviceToken);

    const rePin = await app.inject({
      method: 'POST',
      url: `/v1/staff/${cook.id}/pin`,
      headers: staff.owner.headers,
      payload: { pin: '5555' },
    });
    expect(rePin.statusCode).toBe(204);
    expect(
      code(await app.inject({ method: 'GET', url: '/v1/auth/session', headers: cookHeaders })),
    ).toBe('SESSION_REVOKED');
    const withNewPin = await loginWithPin(app, staff.deviceToken, '5555');
    const h = staffHeaders(withNewPin.token, staff.deviceToken);

    const off = await app.inject({
      method: 'POST',
      url: `/v1/staff/${cook.id}/deactivate`,
      headers: staff.owner.headers,
    });
    expect(off.statusCode).toBe(204);
    expect(code(await app.inject({ method: 'GET', url: '/v1/auth/session', headers: h }))).toBe(
      'SESSION_REVOKED',
    );
    const gone = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin: '5555' },
    });
    expect(code(gone)).toBe('PIN_INVALID');

    const selfOff = await app.inject({
      method: 'POST',
      url: `/v1/staff/${staff.owner.employeeId}/deactivate`,
      headers: staff.owner.headers,
    });
    expect(selfOff.statusCode).toBe(409);

    const list = await app.inject({
      method: 'GET',
      url: '/v1/staff',
      headers: staff.owner.headers,
    });
    const names = list
      .json<{ employees: Employee[] }>()
      .employees.map((e) => [e.displayName, e.active]);
    expect(names).toEqual([
      ['Cashier', true],
      ['Manager', true],
      ['New Cook', false],
      ['Owner', true],
    ]);
  });

  it('revoking a device ends its sessions and refuses its token', async () => {
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.owner.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Doomed' },
    });
    const { deviceToken, device } = reg.json<RegisterDeviceResponse>();
    const login = await loginWithPin(app, deviceToken, PINS.cashier);
    const headers = staffHeaders(login.token, deviceToken);
    expect((await app.inject({ method: 'GET', url: '/v1/auth/session', headers })).statusCode).toBe(
      200,
    );

    const revoke = await app.inject({
      method: 'POST',
      url: `/v1/devices/${device.id}/revoke`,
      headers: staff.owner.headers,
    });
    expect(revoke.statusCode).toBe(204);
    expect(code(await app.inject({ method: 'GET', url: '/v1/auth/session', headers }))).toBe(
      'SESSION_REVOKED',
    );
    const relogin = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': deviceToken },
      payload: { pin: PINS.cashier },
    });
    expect(relogin.statusCode).toBe(401);
    expect(['DEVICE_REVOKED', 'DEVICE_UNKNOWN']).toContain(code(relogin));
  });
});
