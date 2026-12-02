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
import { PINS, refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Audit 2026-11-19 time clock fixes over HTTP: a manager's times later than now are refused
 * (A5-06), a clock-in over a recorded shift names it in shop time (A5-06), a hub clock that
 * stepped back never gives the employee a server error (A5-08), and a driver out on a run
 * cannot clock out (A5-05). Watsonville time (PST, UTC-8).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('time clock audit fixes (API)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Thursday 2026-11-19, noon PST.
  const clock = fakeClock('2026-11-19T20:00:00Z');
  const location = systemIdGen.next();
  const punch = (action: string, pin: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/time-clock/punch',
      headers: { 'x-device-token': staff.deviceToken, 'idempotency-key': systemIdGen.next() },
      payload: { pin, action },
    });
  const status = (pin: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/time-clock/status',
      headers: { 'x-device-token': staff.deviceToken },
      payload: { pin },
    });
  const manager = (method: 'POST' | 'PUT', url: string, payload: object) =>
    app.inject({ method, url, headers: staff.manager.headers, payload });
  const error = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: { code: string; message: string } }).error;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_time_clock_audit'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'time_clock_audit_api',
        name: 'Time clock audit API',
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
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'time_clock_audit_api',
        SESSION_IDLE_SECONDS: '86400',
      }),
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

  it('A5-06: at noon a manager cannot add 9 to 5; a clock-in over a recorded 9 to 5 names it', async () => {
    clock.set('2026-11-19T20:00:00Z');
    staff = await refreshLogins(app, staff);
    const add = {
      employeeId: staff.cashier.employeeId,
      clockInAt: '2026-11-19T17:00:00.000Z',
      clockOutAt: '2026-11-20T01:00:00.000Z',
      breaks: [],
      reason: 'Forgot to clock in',
    };
    const future = await manager('POST', '/v1/time-clock/shifts', add);
    expect([future.statusCode, error(future)]).toMatchObject([
      400,
      {
        code: 'TIME_SHIFT_IN_FUTURE',
        message:
          'Times cannot be later than now. If they are still working, leave the clock-out empty.',
      },
    ]);
    // A shift recorded before this fix: 9:00 AM to 5:00 PM.
    await db
      .insertInto('time_entries')
      .values({
        id: systemIdGen.next(),
        location_id: location,
        employee_id: staff.cashier.employeeId,
        clock_in_at: new Date(add.clockInAt),
        clock_out_at: new Date(add.clockOutAt),
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    clock.set('2026-11-19T20:30:00Z');
    const res = await punch('CLOCK_IN', PINS.cashier);
    expect([res.statusCode, error(res)]).toMatchObject([
      409,
      {
        code: 'TIME_SHIFT_OVERLAP',
        message:
          'You already have a shift from Thu, Nov 19, 9:00 AM to 5:00 PM. Ask a manager to fix that shift, then clock in.',
      },
    ]);
  });

  it('A5-06: a fix with a clock-out later than now is refused', async () => {
    clock.set('2026-11-19T21:00:00Z');
    staff = await refreshLogins(app, staff);
    expect((await punch('CLOCK_IN', PINS.manager)).statusCode).toBe(200);
    const open = await db
      .selectFrom('time_entries')
      .select(['id', 'revision'])
      .where('employee_id', '=', staff.manager.employeeId)
      .where('clock_out_at', 'is', null)
      .executeTakeFirstOrThrow();
    const res = await manager('PUT', `/v1/time-clock/shifts/${open.id}`, {
      expectedRevision: open.revision,
      clockInAt: '2026-11-19T21:00:00.000Z',
      clockOutAt: '2026-11-19T23:00:00.000Z',
      breaks: [],
      reason: 'Leaving at 3',
    });
    expect([res.statusCode, error(res).code]).toEqual([400, 'TIME_SHIFT_IN_FUTURE']);
  });

  it('A5-08: after the hub clock steps back, status, break end and clock-out all answer', async () => {
    clock.set('2026-11-19T22:00:00Z');
    expect((await punch('REST_START', PINS.manager)).statusCode).toBe(200);
    // The clock steps back 30 minutes, to before the break started.
    clock.set('2026-11-19T21:30:00Z');
    expect((await status(PINS.manager)).statusCode).toBe(200);
    const ended = await punch('BREAK_END', PINS.manager);
    expect(ended.statusCode).toBe(200);
    // And further back, to before the clock-in.
    clock.set('2026-11-19T20:30:00Z');
    const out = await punch('CLOCK_OUT', PINS.manager);
    expect(out.statusCode).toBe(200);
    expect(TimeClockStateSchema.parse(out.json()).shift).toMatchObject({
      clockInAt: '2026-11-19T21:00:00.000Z',
      clockOutAt: '2026-11-19T22:00:00.000Z',
      breaks: [
        { kind: 'REST', startAt: '2026-11-19T22:00:00.000Z', endAt: '2026-11-19T22:00:00.000Z' },
      ],
      workedMinutes: 60,
    });
    const notes = await db
      .selectFrom('audit_logs')
      .select('action')
      .where('location_id', '=', location)
      .where('action', '=', 'TIME_PUNCH_CLAMPED')
      .execute();
    expect(notes).toHaveLength(2);
  });

  it('A5-05: a driver out on a run cannot clock out until back', async () => {
    clock.set('2026-11-20T02:00:00Z');
    expect((await punch('CLOCK_IN', PINS.owner)).statusCode).toBe(200);
    const shiftId = systemIdGen.next();
    const runId = systemIdGen.next();
    await db
      .insertInto('driver_shifts')
      .values({
        id: shiftId,
        location_id: location,
        employee_id: staff.owner.employeeId,
        bank_cents: 0,
        status: 'OPEN',
        availability: 'AVAILABLE',
        version: 1,
        opened_at: clock.now(),
        closed_at: null,
      })
      .execute();
    await db
      .insertInto('delivery_runs')
      .values({
        id: runId,
        location_id: location,
        shift_id: shiftId,
        employee_id: staff.owner.employeeId,
        version: 1,
        status: 'DEPARTED',
        departed_at: clock.now(),
        returned_at: null,
      })
      .execute();
    clock.set('2026-11-20T02:30:00Z');
    const refused = await punch('CLOCK_OUT', PINS.owner);
    expect([refused.statusCode, error(refused)]).toMatchObject([
      409,
      {
        code: 'ACTIVE_RUN',
        message: 'You are still out on a delivery run. Clock out when you are back.',
      },
    ]);
    await db
      .updateTable('delivery_runs')
      .set({ status: 'RETURNED', returned_at: clock.now() })
      .where('id', '=', runId)
      .execute();
    expect((await punch('CLOCK_OUT', PINS.owner)).statusCode).toBe(200);
  });
});
