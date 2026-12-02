import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PairingCodeResponse, RegisterDeviceResponse } from '@cassidys/contracts';
import { createDb, hashPin, resetAndMigrate, StaffStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * Wave 24 review: the kitchen screen locked itself to the PIN pad after two minutes without a
 * touch, so in a quiet spell the next ticket was not seen. A cook on a paired kitchen screen
 * now stays signed in for the shift; nobody else does, and a cook on a shop terminal does not.
 */
const baseUrl = testDatabaseBaseUrl();
const COOK_PIN = '7719';

describe.skipIf(baseUrl === undefined)('kitchen screen sessions through the hub', () => {
  let db: Db;
  let app: FastifyInstance;
  let staff: StaffFixture;
  let screenToken: string;
  let cookId: string;
  const clock = fakeClock('2026-11-15T19:00:00.000Z');
  const locationId = systemIdGen.next();
  const session = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/v1/auth/session', headers });

  beforeAll(async () => {
    const url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_kitchen_screen');
    db = createDb({ connectionString: url, max: 4, applicationName: 'cassidys-api-kds-test' });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'kitchen_screen',
        name: 'Kitchen screen',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'kitchen_screen' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
    cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin(COOK_PIN),
      now: clock.now(),
    });
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.manager.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name: 'Kitchen wall', kind: 'KDS' },
    });
    expect(registered.statusCode).toBe(201);
    screenToken = registered.json<RegisterDeviceResponse>().deviceToken;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('a cook on the kitchen screen stays signed in through hours without a touch', async () => {
    const login = await loginWithPin(app, screenToken, COOK_PIN, cookId);
    expect(login.session.idleTimeoutSeconds).toBe(43_200);
    const headers = staffHeaders(login.token, screenToken);
    clock.advanceSeconds(3 * 3600);
    expect((await session(headers)).statusCode).toBe(200);
    clock.advanceSeconds(4 * 3600);
    expect((await session(headers)).statusCode).toBe(200);
  });

  it('the 12-hour cap on any sign-in still ends a cook session on the kitchen screen', async () => {
    const login = await loginWithPin(app, screenToken, COOK_PIN, cookId);
    const headers = staffHeaders(login.token, screenToken);
    for (let hour = 0; hour < 11; hour += 1) {
      clock.advanceSeconds(3600);
      expect((await session(headers)).statusCode).toBe(200);
    }
    clock.advanceSeconds(3601);
    expect((await session(headers)).statusCode).toBe(401);
  });

  it('a cook on a shop terminal keeps the two minutes', async () => {
    const login = await loginWithPin(app, staff.deviceToken, COOK_PIN, cookId);
    expect(login.session.idleTimeoutSeconds).toBe(120);
    const headers = staffHeaders(login.token, staff.deviceToken);
    clock.advanceSeconds(121);
    expect((await session(headers)).statusCode).toBe(401);
  });

  it.each([
    ['manager', PINS.manager],
    ['cashier', PINS.cashier],
    ['owner', PINS.owner],
  ] as const)('a %s who signs in on the kitchen screen keeps the two minutes', async (who, pin) => {
    const login = await loginWithPin(app, screenToken, pin, staff[who].employeeId);
    expect(login.session.idleTimeoutSeconds).toBe(120);
    const headers = staffHeaders(login.token, screenToken);
    clock.advanceSeconds(121);
    expect((await session(headers)).statusCode).toBe(401);
  });
});
