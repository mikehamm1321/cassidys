import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { PairingCodeResponse, RegisterDeviceResponse } from '@cassidys/contracts';
import { createDb, resetAndMigrate, StaffStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M10-T01 threat model: guessing PINs and pairing codes. With 4-digit PINs and one PIN per
 * person, the only defence is how many guesses a terminal gets. Every way to try a PIN
 * (sign-in, the time clock, a manager approval) shares one budget per terminal: five wrong
 * in fifteen minutes locks it for five minutes, guesses sent at once count too, and
 * signing in with your own PIN does not buy more guesses.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: PIN guessing tests skipped');

interface ErrorBody {
  error: { code: string; message: string };
}

describe.skipIf(!base)('PIN and pairing-code guessing (M10-T01)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T19:00:00.000Z');
  const loc = systemIdGen.next();
  const code = (res: LightMyRequestResponse) => res.json<ErrorBody>().error.code;

  /** A freshly paired terminal, so each test starts with a full budget. */
  const terminal = async (name: string) => {
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.owner.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/devices/register',
      payload: { pairingCode, name },
    });
    expect(reg.statusCode).toBe(201);
    const token = reg.json<RegisterDeviceResponse>().deviceToken;
    return Object.assign(
      (pin: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/auth/pin',
          headers: { 'x-device-token': token },
          payload: { pin },
        }),
      {
        token,
        clock: (pin: string) =>
          app.inject({
            method: 'POST',
            url: '/v1/time-clock/status',
            headers: { 'x-device-token': token },
            payload: { pin },
          }),
      },
    );
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_pin_guessing'),
      max: 8,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'pin_guessing',
        name: 'PIN guessing',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'pin_guessing' }),
      db,
      clock,
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('guesses sent all at once still get only five tries', async () => {
    const attempt = await terminal('Burst');
    const results = await Promise.all(Array.from({ length: 12 }, () => attempt('9999')));
    const wrong = results.filter((r) => r.statusCode === 401).length;
    const locked = results.filter((r) => r.statusCode === 423).length;
    expect(wrong + locked).toBe(12);
    expect(wrong).toBeLessThanOrEqual(4);
    expect((await attempt(PINS.owner)).statusCode).toBe(423);
  });

  it('a try over the budget is refused without checking the PIN, even the right one', async () => {
    const attempt = await terminal('Over budget');
    // What a burst leaves: five tries already taken in this window, not yet locked.
    await db
      .updateTable('devices')
      .set({ failed_pin_attempts: 5, pin_window_started_at: clock.now(), locked_until: null })
      .where('name', '=', 'Over budget')
      .execute();
    const res = await attempt(PINS.owner);
    expect(res.statusCode).toBe(423);
    expect(code(res)).toBe('DEVICE_LOCKED');
  });

  it('the time clock spends the same budget, and every wrong PIN is recorded', async () => {
    const attempt = await terminal('Clock');
    for (let i = 0; i < 4; i++) expect(code(await attempt('9999'))).toBe('PIN_INVALID');
    const viaClock = await attempt.clock('9999');
    expect(viaClock.statusCode).toBe(423);
    const rejected = await db
      .selectFrom('audit_logs as a')
      .innerJoin('devices as d', 'd.id', 'a.device_id')
      .select(['a.details'])
      .where('d.name', '=', 'Clock')
      .where('a.action', '=', 'PIN_REJECTED')
      .execute();
    expect(rejected.map((r) => (r.details as { source: string }).source)).toEqual([
      'SIGN_IN',
      'SIGN_IN',
      'SIGN_IN',
      'SIGN_IN',
      'TIME_CLOCK',
    ]);
    expect(JSON.stringify(rejected)).not.toContain('9999'); // never the PIN itself
  });

  it('a right PIN finishing after a new window opened gives back nothing in the new window', async () => {
    const attempt = await terminal('Window edge');
    const device = await db
      .selectFrom('devices')
      .select('id')
      .where('name', '=', 'Window edge')
      .executeTakeFirstOrThrow();
    const store = new StaffStore(db);
    const policy = { maxFailures: 5, lockoutSeconds: 300, windowSeconds: 900 };
    // A right PIN's try is taken in the old window...
    const old = await store.claimDevicePinAttempt(device.id, clock.now(), policy);
    clock.advanceMinutes(16);
    // ...a new window opens with a wrong PIN...
    expect(code(await attempt('9999'))).toBe('PIN_INVALID');
    // ...and the old try's refund lands now: the new window keeps its wrong PIN.
    await store.refundDevicePinAttempt(device.id, old.windowStartedAt);
    const row = await db
      .selectFrom('devices')
      .select('failed_pin_attempts')
      .where('id', '=', device.id)
      .executeTakeFirstOrThrow();
    expect(row.failed_pin_attempts).toBe(1);
    staff = await refreshLogins(app, staff);
  });

  it('signing in with your own PIN does not give more guesses', async () => {
    staff = await refreshLogins(app, staff);
    const attempt = await terminal('Own PIN');
    for (let i = 0; i < 4; i++) expect(code(await attempt('9999'))).toBe('PIN_INVALID');
    expect((await attempt(PINS.cashier)).statusCode).toBe(201);
    const fifth = await attempt('9999');
    expect(fifth.statusCode).toBe(423);
    expect(code(fifth)).toBe('DEVICE_LOCKED');
  });

  it('a typo now and then never locks a busy terminal', async () => {
    staff = await refreshLogins(app, staff);
    const attempt = await terminal('Busy');
    for (let shift = 0; shift < 6; shift++) {
      expect(code(await attempt('9999'))).toBe('PIN_INVALID'); // one typo...
      for (let i = 0; i < 3; i++) expect((await attempt(PINS.cashier)).statusCode).toBe(201);
      clock.advanceMinutes(16); // ...a quarter of an hour apart
    }
    staff = await refreshLogins(app, staff);
  });

  it('a manager approval PIN shares the terminal budget, and a refusal names no one', async () => {
    staff = await refreshLogins(app, staff);
    const approve = (pin: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/auth/override',
        headers: staff.cashier.headers,
        payload: { pin, permission: 'REFUND', reason: 'guessing' },
      });
    // The cashier's own PIN cannot approve: the answer must not say whose PIN it is.
    const own = await approve(PINS.cashier);
    expect(own.statusCode).toBe(403);
    expect(own.json<ErrorBody>().error.message).not.toMatch(/Cashier/);
    // The owner can still see who asked and whose PIN it was.
    const denied = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'details'])
      .where('action', '=', 'OVERRIDE_DENIED')
      .execute();
    expect(denied).toEqual([
      {
        actor_employee_id: staff.cashier.employeeId,
        details: { permission: 'REFUND', pinOwnerId: staff.cashier.employeeId },
      },
    ]);
    // A right PIN (even one that cannot approve) gives back its try: five wrong ones lock.
    for (let i = 0; i < 4; i++) expect(code(await approve('0000'))).toBe('PIN_INVALID');
    const locked = await approve('0001');
    expect(locked.statusCode).toBe(423);
    expect(code(locked)).toBe('DEVICE_LOCKED');
    // Locked for the right PIN too, and for sign-in on that terminal.
    expect((await approve(PINS.manager)).statusCode).toBe(423);
    clock.advanceSeconds(301);
    staff = await refreshLogins(app, staff);
    expect((await approve(PINS.manager)).statusCode).toBe(201);
  });

  it('wrong pairing codes are limited across the hub, so a live code cannot be guessed', async () => {
    staff = await refreshLogins(app, staff);
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.owner.headers,
    });
    const { pairingCode } = issued.json<PairingCodeResponse>();
    const register = (c: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/devices/register',
        payload: { pairingCode: c, name: 'Guess' },
      });
    const wrong = pairingCode === '000000' ? '000001' : '000000';
    for (let i = 0; i < 10; i++) expect(code(await register(wrong))).toBe('PAIRING_CODE_INVALID');
    const limited = await register(pairingCode);
    expect(limited.statusCode).toBe(429);
    expect(code(limited)).toBe('PAIRING_RATE_LIMITED');
    clock.advanceMinutes(11);
    staff = await refreshLogins(app, staff);
    // Codes sent all at once are counted as they arrive: at most ten are checked.
    const live = (
      await app.inject({
        method: 'POST',
        url: '/v1/devices/pairing-codes',
        headers: staff.owner.headers,
      })
    ).json<PairingCodeResponse>().pairingCode;
    const burst = await Promise.all(
      Array.from({ length: 30 }, (_, i) => register(String(100000 + i))),
    );
    expect(burst.filter((r) => r.statusCode === 401).length).toBeLessThanOrEqual(10);
    expect(burst.filter((r) => r.statusCode === 429).length).toBeGreaterThanOrEqual(20);
    expect((await register(live)).statusCode).toBe(429);
    expect(code(limited)).toBe('PAIRING_RATE_LIMITED');
    clock.advanceMinutes(11);
    expect((await register(pairingCode)).statusCode).toBe(401); // that code has expired by now
    staff = await refreshLogins(app, staff);
    const fresh = await app.inject({
      method: 'POST',
      url: '/v1/devices/pairing-codes',
      headers: staff.owner.headers,
    });
    expect((await register(fresh.json<PairingCodeResponse>().pairingCode)).statusCode).toBe(201);
  });

  // A6-06: "that PIN is already in use" is a right guess at someone's PIN. Staff rights would
  // otherwise let anyone learn every PIN by trying, unseen and without limit.
  it('a PIN refused as already in use spends the terminal budget and is recorded', async () => {
    staff = await refreshLogins(app, staff);
    const attempt = await terminal('Staff screen');
    const signedIn = await attempt(PINS.owner);
    expect(signedIn.statusCode).toBe(201);
    const { token } = signedIn.json<{ token: string }>();
    const device = await db
      .selectFrom('devices')
      .select('id')
      .where('name', '=', 'Staff screen')
      .executeTakeFirstOrThrow();
    const setPin = (pin: string) =>
      app.inject({
        method: 'POST',
        url: `/v1/staff/${staff.cashier.employeeId}/pin`,
        headers: { authorization: `Bearer ${token}`, 'x-device-token': attempt.token },
        payload: { pin },
      });
    const tries = async () =>
      (
        await db
          .selectFrom('devices')
          .select('failed_pin_attempts')
          .where('id', '=', device.id)
          .executeTakeFirstOrThrow()
      ).failed_pin_attempts;
    // A PIN nobody else has is no guess: it costs nothing, however often.
    for (let i = 0; i < 6; i++) expect((await setPin(PINS.cashier)).statusCode).toBe(204);
    expect(await tries()).toBe(0);
    // Wrong sign-ins and "in use" answers share one budget: two plus three lock the terminal.
    for (let i = 0; i < 2; i++) expect(code(await attempt('9999'))).toBe('PIN_INVALID');
    for (let i = 0; i < 2; i++) expect(code(await setPin(PINS.manager))).toBe('PIN_IN_USE');
    const locked = await setPin(PINS.manager);
    expect(locked.statusCode).toBe(423);
    expect(code(locked)).toBe('DEVICE_LOCKED');
    // Locked for every PIN on that terminal, including a free one and a sign-in.
    expect(code(await setPin(PINS.cashier))).toBe('DEVICE_LOCKED');
    expect((await attempt(PINS.owner)).statusCode).toBe(423);
    const rejected = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'details'])
      .where('device_id', '=', device.id)
      .where('action', '=', 'PIN_REJECTED')
      .orderBy('occurred_at')
      .execute();
    const inUse = rejected.filter(
      (r) => (r.details as { source: string }).source === 'STAFF_PIN_SET',
    );
    expect(inUse).toHaveLength(3);
    for (const r of inUse) {
      expect(r.actor_employee_id).toBe(staff.owner.employeeId);
      expect(r.details).toMatchObject({
        reason: 'PIN_IN_USE',
        targetEmployeeId: staff.cashier.employeeId,
      });
    }
    expect(JSON.stringify(rejected)).not.toContain(PINS.manager); // never the PIN itself
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('device_id', '=', device.id)
        .where('action', '=', 'DEVICE_LOCKED')
        .execute(),
    ).toHaveLength(1);
  });
});
