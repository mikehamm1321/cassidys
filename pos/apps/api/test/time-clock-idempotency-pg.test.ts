import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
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
import { requestFingerprint } from '../src/idempotency';
import { PINS, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Wave 24 review: a punch whose reply was lost came back as 409 "already clocked in" when
 * the terminal retried. The punch now takes an Idempotency-Key.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('time clock punch idempotency', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T18:00:00Z');
  const location = systemIdGen.next();
  const punch = (action: string, key: string | undefined) =>
    app.inject({
      method: 'POST',
      url: '/v1/time-clock/punch',
      headers: {
        'x-device-token': staff.deviceToken,
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      payload: { pin: PINS.cashier, action },
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_punch_idem'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'punch_idem',
        name: 'Punch idempotency',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'punch_idem' }),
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

  it('needs a key', async () => {
    const res = await punch('CLOCK_IN', undefined);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('answers a retry of a punch with the punch it saved, not "already clocked in"', async () => {
    const first = await punch('CLOCK_IN', 'punch-tap-1');
    expect(first.statusCode).toBe(200);
    clock.advanceMinutes(1);
    const retry = await punch('CLOCK_IN', 'punch-tap-1');
    expect(retry.statusCode).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.json()).toEqual(first.json());
    // A new tap is a new punch, and is refused as it should be.
    const again = await punch('CLOCK_IN', 'punch-tap-2');
    expect(again.statusCode).toBe(409);
    expect(again.json<{ error: { code: string } }>().error.code).toBe('TIME_ALREADY_CLOCKED_IN');
  });

  it('stores no hash of the PIN, and binds the key to the device', async () => {
    const rows = await db
      .selectFrom('idempotency_keys')
      .select(['scope', 'request_hash'])
      .where('key', '=', 'punch-tap-1')
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.scope).toMatch(/^POST \/v1\/time-clock\/punch device:/);
    const url = '/v1/time-clock/punch';
    expect(rows[0]?.request_hash).toBe(requestFingerprint('POST', url, { action: 'CLOCK_IN' }));
    expect(rows[0]?.request_hash).not.toBe(
      requestFingerprint('POST', url, { pin: PINS.cashier, action: 'CLOCK_IN' }),
    );
  });
});
