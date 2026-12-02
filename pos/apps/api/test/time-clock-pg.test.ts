import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TimeClockStateSchema } from '@cassidys/contracts';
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
import { PINS, seedStaff, type StaffFixture } from './helpers/staff';

/** M9-T08b: punching the time clock on a terminal with a PIN (no POS session). */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('time clock punches (M9-T08b)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T18:00:00Z');
  const location = systemIdGen.next();
  const send = (url: string, payload: object, device = true) =>
    app.inject({
      method: 'POST',
      url,
      // A fresh Idempotency-Key per call, as the terminal sends one per tap (wave 24).
      headers: device
        ? { 'x-device-token': staff.deviceToken, 'idempotency-key': systemIdGen.next() }
        : {},
      payload,
    });
  const punch = (action: string, pin = PINS.cashier) =>
    send('/v1/time-clock/punch', { pin, action });
  const code = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string } }).error.code;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_time_clock'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'time_clock_api',
        name: 'Time clock API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'time_clock_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('shows where the employee stands, then clocks in, takes a meal, and clocks out', async () => {
    const off = await send('/v1/time-clock/status', { pin: PINS.cashier });
    expect(off.statusCode).toBe(200);
    expect(TimeClockStateSchema.parse(off.json())).toMatchObject({ status: 'OFF', shift: null });

    const inn = await punch('CLOCK_IN');
    expect(inn.statusCode).toBe(200);
    expect(TimeClockStateSchema.parse(inn.json())).toMatchObject({
      status: 'WORKING',
      punched: { action: 'CLOCK_IN', at: '2026-11-09T18:00:00.000Z' },
      shift: { clockInAt: '2026-11-09T18:00:00.000Z', clockOutAt: null, workedMinutes: 0 },
    });
    clock.advanceMinutes(240);
    expect((await punch('MEAL_START')).json()).toMatchObject({ status: 'ON_MEAL' });
    clock.advanceMinutes(30);
    expect((await punch('BREAK_END')).json()).toMatchObject({
      status: 'WORKING',
      shift: { workedMinutes: 240 },
    });
    clock.advanceMinutes(60);
    expect((await punch('REST_START')).json()).toMatchObject({ status: 'ON_REST' });
    clock.advanceMinutes(10);
    // Rest breaks are paid; clocking out on one ends it.
    const out = TimeClockStateSchema.parse((await punch('CLOCK_OUT')).json());
    expect(out).toMatchObject({ status: 'OFF', shift: { workedMinutes: 310 } });
    expect(out.shift?.breaks.map((b) => [b.kind, b.endAt])).toEqual([
      ['MEAL', '2026-11-09T22:30:00.000Z'],
      ['REST', '2026-11-09T23:40:00.000Z'],
    ]);
  });

  it('refuses a punch that does not fit, with what to do', async () => {
    const res = await punch('BREAK_END');
    expect(res.statusCode).toBe(409);
    expect(code(res)).toBe('TIME_NOT_CLOCKED_IN');
    expect((await punch('CLOCK_IN', PINS.manager)).statusCode).toBe(200);
    const again = await punch('CLOCK_IN', PINS.manager);
    expect([again.statusCode, code(again)]).toEqual([409, 'TIME_ALREADY_CLOCKED_IN']);
  });

  it('needs a paired terminal, and never starts a POS session', async () => {
    expect(
      (await send('/v1/time-clock/punch', { pin: PINS.cashier, action: 'CLOCK_IN' }, false))
        .statusCode,
    ).toBe(401);
    const sessions = await db
      .selectFrom('staff_sessions')
      .select((eb) => eb.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    const before = Number(sessions.n);
    await send('/v1/time-clock/status', { pin: PINS.cashier });
    const after = await db
      .selectFrom('staff_sessions')
      .select((eb) => eb.fn.countAll().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(before);
  });

  it('a wrong PIN counts toward the same lockout as sign-in', async () => {
    const wrong = await punch('CLOCK_IN', '9999');
    expect([wrong.statusCode, code(wrong)]).toEqual([401, 'PIN_INVALID']);
    for (let i = 0; i < 3; i++) await punch('CLOCK_IN', '9999');
    // Security review: a correct PIN on the time clock must not reset the terminal's
    // count, or anyone could guess four PINs, check their own status, and guess again.
    expect((await send('/v1/time-clock/status', { pin: PINS.cashier })).statusCode).toBe(200);
    const locked = await punch('CLOCK_IN', '9999');
    expect([locked.statusCode, code(locked)]).toEqual([423, 'DEVICE_LOCKED']);
    // Sign-in on this terminal is locked too.
    const signIn = await app.inject({
      method: 'POST',
      url: '/v1/auth/pin',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin: PINS.cashier },
    });
    expect(signIn.statusCode).toBe(423);
  });
});
