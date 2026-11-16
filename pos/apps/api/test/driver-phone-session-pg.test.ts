import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PairingCodeResponse, RegisterDeviceResponse } from '@cassidys/contracts';
import { createDb, hashPin, resetAndMigrate, StaffStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { idleSecondsFor } from '../src/auth/service';
import { loadConfig } from '../src/config';
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * Owner, 2026-11-14: "keep phones signed in 15 minutes". Only a driver on a paired driver
 * phone gets the longer idle time; a shared shop terminal stays at two minutes for everyone,
 * and a manager or cashier who signs in on a driver phone stays at two minutes too.
 */
const baseUrl = testDatabaseBaseUrl();
const DRIVER_PIN = '4821';

describe('which sessions get the driver phone idle time', () => {
  const policy = {
    idleSeconds: 120,
    driverPhoneIdleSeconds: 900,
    kitchenScreenIdleSeconds: 43_200,
  };
  it.each([
    ['DISPATCH', 'DRIVER', 900],
    ['DISPATCH', 'MANAGER', 120],
    ['DISPATCH', 'OWNER', 120],
    ['DISPATCH', 'CASHIER', 120],
    ['TERMINAL', 'DRIVER', 120],
    ['KDS', 'DRIVER', 120],
    ['KDS', 'COOK', 43_200],
    ['KDS', 'MANAGER', 120],
    ['KDS', 'OWNER', 120],
    ['KDS', 'CASHIER', 120],
    ['TERMINAL', 'COOK', 120],
    ['DISPATCH', 'COOK', 120],
    ['HUB', 'DRIVER', 120],
  ])('%s device, %s: %i seconds', (kind, role, seconds) => {
    expect(idleSecondsFor(policy, kind, role)).toBe(seconds);
  });
  it('never makes a driver phone shorter than a shop terminal', () => {
    expect(
      idleSecondsFor(
        { idleSeconds: 300, driverPhoneIdleSeconds: 60, kitchenScreenIdleSeconds: 60 },
        'DISPATCH',
        'DRIVER',
      ),
    ).toBe(300);
  });
  it('never makes a kitchen screen shorter than a shop terminal', () => {
    expect(
      idleSecondsFor(
        { idleSeconds: 300, driverPhoneIdleSeconds: 60, kitchenScreenIdleSeconds: 60 },
        'KDS',
        'COOK',
      ),
    ).toBe(300);
  });
});

describe.skipIf(baseUrl === undefined)('driver phone sessions through the hub', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  let phoneToken: string;
  let driverId: string;
  const clock = fakeClock('2026-11-14T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const session = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/v1/auth/session', headers });

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_driver_phone');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-phone-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'driver_phone',
        name: 'Driver phone',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'driver_phone' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
    driverId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: driverId,
      locationId,
      displayName: 'Driver',
      roleId: 'DRIVER',
      pinHash: await hashPin(DRIVER_PIN),
      now: clock.now(),
    });
    // The driver page pairs itself as a DISPATCH device with a code from a manager.
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.manager.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Driver app', kind: 'DISPATCH' },
    });
    expect(registered.statusCode).toBe(201);
    phoneToken = registered.json<RegisterDeviceResponse>().deviceToken;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('a driver on the driver phone stays signed in through 15 idle minutes, not longer', async () => {
    const login = await loginWithPin(app, phoneToken, DRIVER_PIN, driverId);
    expect(login.session.idleTimeoutSeconds).toBe(900);
    const headers = staffHeaders(login.token, phoneToken);
    // The page locks itself from this number, so it must be what the hub enforces.
    expect((await session(headers)).json<{ idleTimeoutSeconds: number }>().idleTimeoutSeconds).toBe(
      900,
    );
    clock.advanceSeconds(899);
    expect((await session(headers)).statusCode).toBe(200);
    clock.advanceSeconds(899); // the window slides with each request
    expect((await session(headers)).statusCode).toBe(200);
    clock.advanceSeconds(901);
    const expired = await session(headers);
    expect(expired.statusCode).toBe(401);
    expect(expired.json<{ error: { code: string } }>().error.code).toBe('SESSION_EXPIRED');
  });

  it('a driver on a shop terminal keeps the two minutes', async () => {
    const login = await loginWithPin(app, staff.deviceToken, DRIVER_PIN, driverId);
    expect(login.session.idleTimeoutSeconds).toBe(120);
    const headers = staffHeaders(login.token, staff.deviceToken);
    clock.advanceSeconds(121);
    expect((await session(headers)).statusCode).toBe(401);
  });

  it.each([
    ['manager', PINS.manager],
    ['cashier', PINS.cashier],
    ['owner', PINS.owner],
  ] as const)('a %s who signs in on a driver phone keeps the two minutes', async (who, pin) => {
    const login = await loginWithPin(app, phoneToken, pin, staff[who].employeeId);
    expect(login.session.idleTimeoutSeconds).toBe(120);
    const headers = staffHeaders(login.token, phoneToken);
    clock.advanceSeconds(121);
    expect((await session(headers)).statusCode).toBe(401);
  });
});
