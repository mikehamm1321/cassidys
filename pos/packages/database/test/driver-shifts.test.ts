import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { OutboxQueue } from '../src/outbox/queue';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('driver operational shifts', () => {
  let db: Db, url: string, store: DriverShiftStore;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    other = systemIdGen.next();
  const driver = systemIdGen.next(),
    foreign = systemIdGen.next(),
    inactive = systemIdGen.next(),
    cashier = systemIdGen.next();
  const shiftId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: driver };
  const open = { type: 'OPEN' as const, shiftId, employeeId: driver, bankCents: 2000 };
  const run = (
    command: Parameters<DriverShiftStore['execute']>[1],
    key: string,
    canManage = false,
  ) => store.execute(location, command, { actor, key, canManage });
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_driver_shifts');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, other])
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
    for (const [id, loc, role, active] of [
      [driver, location, 'DRIVER', true],
      [foreign, other, 'DRIVER', true],
      [inactive, location, 'DRIVER', false],
      [cashier, location, 'CASHIER', true],
    ] as const) {
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: loc,
          display_name: `Synthetic ${role}`,
          role_id: role,
          active,
          pin_hash: 'test-only',
          locked_until: null,
          failed_pin_attempts: 0,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    }
    store = new DriverShiftStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('opens once under simultaneous retry and persists an immutable event with an opaque notification', async () => {
    const [first, duplicate] = await Promise.all([run(open, 'open'), run(open, 'open')]);
    expect(duplicate).toEqual(first);
    expect(first).toEqual({ shiftId, version: 1 });
    expect(await store.get(location, shiftId)).toMatchObject({
      bankCents: 2000,
      status: 'OPEN',
      availability: 'AVAILABLE',
      version: 1,
      openedAt: clock.now().toISOString(),
      closedAt: null,
    });
    const events = await db.selectFrom('driver_shift_events').selectAll().execute();
    expect(events).toHaveLength(1);
    await expect(
      sql`UPDATE driver_shift_events SET version = 2 WHERE shift_id = ${shiftId}`.execute(db),
    ).rejects.toMatchObject({ code: '23001' });
    const messages = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'driver-shift.changed')
      .execute();
    expect(messages).toEqual([{ payload: { shiftId, version: 1 } }]);
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new DriverShiftStore(restarted, clock, systemIdGen).execute(location, open, {
          actor,
          key: 'open',
          canManage: false,
        }),
      ).toEqual(first);
    } finally {
      await restarted.destroy();
    }
  });
  it('refuses a second open shift, foreign/inactive/non-driver targets and unauthorized coworkers', async () => {
    await expect(run({ ...open, shiftId: systemIdGen.next() }, 'second')).rejects.toMatchObject({
      kind: 'ALREADY_OPEN',
    });
    for (const employeeId of [foreign, inactive, cashier])
      await expect(
        run({ ...open, shiftId: systemIdGen.next(), employeeId }, `bad-${employeeId}`, true),
      ).rejects.toMatchObject({ kind: 'DRIVER_UNAVAILABLE' });
    await expect(
      store.execute(
        location,
        { ...open, shiftId: systemIdGen.next() },
        { actor: { ...actor, employeeId: cashier }, key: 'coworker', canManage: false },
      ),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    expect(await store.get(other, shiftId)).toBeUndefined();
  });
  it('accepts one competing availability change and replays original acknowledgements after later changes', async () => {
    const command = {
      type: 'AVAILABILITY' as const,
      shiftId,
      expectedVersion: 1,
      availability: 'UNAVAILABLE' as const,
    };
    const results = await Promise.allSettled([run(command, 'one'), run(command, 'two')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await store.get(location, shiftId)).toMatchObject({
      availability: 'UNAVAILABLE',
      bankCents: 2000,
      version: 2,
    });
    expect(await run(open, 'open')).toEqual({ shiftId, version: 1 });
    await expect(run({ ...open, bankCents: 3000 }, 'open')).rejects.toMatchObject({
      kind: 'KEY_REUSED',
    });
  });
  it('lists no bank values, marks deactivated drivers ineligible and closes without declaring settlement', async () => {
    const roster = await store.roster(location);
    expect(roster.drivers).toHaveLength(1);
    expect(roster.drivers[0]).toMatchObject({
      employeeId: driver,
      eligible: true,
      shift: { id: shiftId, version: 2, availability: 'UNAVAILABLE' },
    });
    expect(JSON.stringify(roster)).not.toContain('bankCents');
    await db.updateTable('employees').set({ active: false }).where('id', '=', driver).execute();
    expect((await store.roster(location)).drivers[0]?.eligible).toBe(false);
    await expect(
      run(
        { type: 'AVAILABILITY', shiftId, expectedVersion: 2, availability: 'AVAILABLE' },
        'inactive-available',
      ),
    ).rejects.toMatchObject({ kind: 'DRIVER_UNAVAILABLE' });
    clock.advance(60_000);
    expect(await run({ type: 'CLOSE', shiftId, expectedVersion: 2 }, 'close', true)).toEqual({
      shiftId,
      version: 3,
    });
    expect(await store.get(location, shiftId)).toMatchObject({
      status: 'CLOSED',
      bankCents: 2000,
      closedAt: clock.now().toISOString(),
    });
    await expect(
      run(
        { type: 'AVAILABILITY', shiftId, expectedVersion: 3, availability: 'AVAILABLE' },
        'closed',
      ),
    ).rejects.toMatchObject({ kind: 'CLOSED' });
  });
  it('rolls back failed notifications and enforces the one-open-shift constraint independently of the service', async () => {
    await db.updateTable('employees').set({ active: true }).where('id', '=', driver).execute();
    const next = { ...open, shiftId: systemIdGen.next(), bankCents: 0 };
    const failure = vi
      .spyOn(OutboxQueue, 'enqueue')
      .mockRejectedValueOnce(new Error('Synthetic outage'));
    try {
      await expect(run(next, 'new')).rejects.toThrow('Synthetic outage');
    } finally {
      failure.mockRestore();
    }
    expect(await store.get(location, next.shiftId)).toBeUndefined();
    await run(next, 'new');
    await expect(
      sql`INSERT INTO driver_shifts(id,location_id,employee_id,bank_cents,status,availability,version,opened_at) VALUES(${systemIdGen.next()},${location},${driver},0,'OPEN','AVAILABLE',1,now())`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      sql`INSERT INTO driver_shifts(id,location_id,employee_id,bank_cents,status,availability,version,opened_at) VALUES(${systemIdGen.next()},${location},${foreign},0,'OPEN','AVAILABLE',1,now())`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
  it('marks a bounded roster as truncated instead of silently omitting drivers', async () => {
    const employees = Array.from({ length: 101 }, (_, index) => ({
      id: systemIdGen.next(),
      location_id: location,
      display_name: `Roster ${index}`,
      role_id: 'DRIVER',
      active: true,
      pin_hash: 'test-only',
      failed_pin_attempts: 0,
      locked_until: null,
      created_at: clock.now(),
      updated_at: clock.now(),
    }));
    await db.insertInto('employees').values(employees).execute();
    const roster = await store.roster(location);
    expect(roster.drivers).toHaveLength(100);
    expect(roster.truncated).toBe(true);
    expect(new Set(roster.drivers.map((entry) => entry.employeeId)).size).toBe(100);
    expect(JSON.stringify(roster)).not.toContain('bankCents');
  });
});
