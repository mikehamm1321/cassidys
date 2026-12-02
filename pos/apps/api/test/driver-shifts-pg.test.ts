import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DriverRosterSchema, DriverShiftSchema } from '@cassidys/contracts';
import { createDb, resetAndMigrate, hashPin, StaffStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('driver shift API authorization and replay', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  let ownHeaders: Record<string, string>, otherHeaders: Record<string, string>;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    driver = systemIdGen.next(),
    coworker = systemIdGen.next(),
    shiftId = systemIdGen.next();
  const open = { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2000 };
  let n = 0;
  const command = (body: Record<string, unknown>, headers = ownHeaders, key = `driver-${++n}`) =>
    app.inject({
      method: 'POST',
      url: '/v1/driver-shifts/commands',
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const get = (path: string, headers = ownHeaders) =>
    app.inject({ method: 'GET', url: `/v1${path}`, headers });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_driver_shifts'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'driver_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'driver_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const store = new StaffStore(db);
    for (const [id, pin] of [
      [driver, '4567'],
      [coworker, '5678'],
    ] as const) {
      await store.createEmployee({
        id,
        locationId: location,
        displayName: 'Synthetic driver',
        roleId: 'DRIVER',
        pinHash: await hashPin(pin),
        now: clock.now(),
      });
    }
    ownHeaders = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '4567', driver)).token,
      staff.deviceToken,
    );
    otherHeaders = staffHeaders(
      (await loginWithPin(app, staff.deviceToken, '5678', coworker)).token,
      staff.deviceToken,
    );
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires dispatch permission, staff and an idempotency key', async () => {
    expect((await get('/drivers/roster', {})).statusCode).toBe(401);
    expect((await get('/drivers/roster', staff.cashier.headers)).statusCode).toBe(403);
    expect((await command(open, staff.cashier.headers)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/driver-shifts/commands',
          headers: ownHeaders,
          payload: open,
        })
      ).statusCode,
    ).toBe(400);
  });
  it('opens self once, accepts only explicit integer cents and replays after HTTP cache removal', async () => {
    expect((await command({ ...open, bankCents: 20.5 })).statusCode).toBe(400);
    const result = await command(open, ownHeaders, 'open');
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ shiftId, version: 1 });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'open').execute();
    expect((await command(open, ownHeaders, 'open')).json()).toEqual(result.json());
    expect(DriverShiftSchema.parse((await get(`/driver-shifts/${shiftId}`)).json()).bankCents).toBe(
      2000,
    );
  });
  it('keeps bank details private and forbids changing another driver while managers can manage shifts', async () => {
    expect((await get(`/driver-shifts/${shiftId}`, otherHeaders)).statusCode).toBe(403);
    expect(
      (
        await command(
          { type: 'AVAILABILITY', shiftId, expectedVersion: 1, availability: 'UNAVAILABLE' },
          otherHeaders,
        )
      ).statusCode,
    ).toBe(403);
    expect((await get(`/driver-shifts/${shiftId}`, staff.manager.headers)).statusCode).toBe(200);
    const roster = DriverRosterSchema.parse((await get('/drivers/roster', otherHeaders)).json());
    expect(roster.drivers).toHaveLength(2);
    expect(JSON.stringify(roster)).not.toContain('bankCents');
    expect(
      (
        await command(
          { type: 'AVAILABILITY', shiftId, expectedVersion: 1, availability: 'UNAVAILABLE' },
          staff.manager.headers,
          'manager-change',
        )
      ).json(),
    ).toEqual({ shiftId, version: 2 });
    expect(
      (
        await command({
          type: 'AVAILABILITY',
          shiftId,
          expectedVersion: 1,
          availability: 'AVAILABLE',
        })
      ).statusCode,
    ).toBe(409);
  });
  it('rechecks management permission before replaying another driver’s cached command', async () => {
    const body = { type: 'AVAILABILITY', shiftId, expectedVersion: 1, availability: 'UNAVAILABLE' };
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    await db
      .updateTable('roles')
      .set({
        permissions: JSON.stringify(
          role.permissions.filter((permission) => permission !== 'DRIVER_SHIFT_MANAGE'),
        ),
      })
      .where('id', '=', 'MANAGER')
      .execute();
    try {
      expect((await command(body, staff.manager.headers, 'manager-change')).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
  });
  it('closes without cash settlement, retains bank and historical acknowledgement, and refuses reopening edits', async () => {
    expect(
      (await command({ type: 'CLOSE', shiftId, expectedVersion: 2 }, ownHeaders, 'close')).json(),
    ).toEqual({ shiftId, version: 3 });
    expect(DriverShiftSchema.parse((await get(`/driver-shifts/${shiftId}`)).json())).toMatchObject({
      status: 'CLOSED',
      bankCents: 2000,
    });
    expect((await command(open, ownHeaders, 'open')).json()).toEqual({ shiftId, version: 1 });
    expect(
      (
        await command({
          type: 'AVAILABILITY',
          shiftId,
          expectedVersion: 3,
          availability: 'AVAILABLE',
        })
      ).statusCode,
    ).toBe(409);
  });
  // Note 6 (owner, 2026-11-25, D-6): every driver starts with the same bank, the hub setting.
  it('records the hub’s one driver bank on a new shift, whatever amount a screen sends', async () => {
    const own = systemIdGen.next();
    const opened = await command(
      { type: 'OPEN', shiftId: own, employeeId: coworker, bankCents: 0 },
      otherHeaders,
      'coworker-open',
    );
    expect(opened.statusCode, opened.body).toBe(200);
    expect(
      DriverShiftSchema.parse((await get(`/driver-shifts/${own}`, otherHeaders)).json()).bankCents,
    ).toBe(2000);
    const config = (value?: string) =>
      loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'driver_api',
        ...(value === undefined ? {} : { DRIVER_BANK_CENTS: value }),
      }).DRIVER_BANK_CENTS;
    expect(config()).toBe(2000);
    expect(config('2500')).toBe(2500);
    expect(() => config('-1')).toThrow();
  });
});
