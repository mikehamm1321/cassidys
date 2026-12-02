import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CustomerExportSchema,
  LoyaltyAccountSchema,
  LoyaltySettingsSchema,
} from '@cassidys/contracts';
import { createDb, CustomerStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M8-T10a through the hub: who may read, join, correct, change the settings and settle;
 * a correction pressed twice counts once; the customer's data export carries the loyalty part.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('loyalty points routes (M8-T10a)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const location = systemIdGen.next();
  const customerId = systemIdGen.next();
  let key = 0;
  const call = (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    headers: Record<string, string>,
    payload?: object,
    idempotencyKey: string | null = `loyalty-${String(++key)}`,
  ) =>
    app.inject({
      method,
      url,
      headers: {
        ...headers,
        ...(idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey }),
      },
      ...(payload === undefined ? {} : { payload }),
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_loyalty'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'loyalty',
        name: 'Loyalty',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loyalty' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId: location,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Dana Points',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: '+18315550188', primary: true }],
        addresses: [],
      },
    });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('settings: off by default, anyone who reads customers sees them, a cashier cannot change them', async () => {
    const read = await call('GET', '/v1/loyalty/settings', staff.cashier.headers, undefined, null);
    expect(read.statusCode).toBe(200);
    expect(LoyaltySettingsSchema.parse(read.json())).toEqual({
      enabled: false,
      pointsPerDollar: 1,
    });
    const cashier = await call('PUT', '/v1/loyalty/settings', staff.cashier.headers, {
      enabled: true,
      pointsPerDollar: 1,
    });
    expect(cashier.statusCode).toBe(403);
    const manager = await call('PUT', '/v1/loyalty/settings', staff.manager.headers, {
      enabled: true,
      pointsPerDollar: 2,
    });
    expect(manager.statusCode).toBe(200);
    expect(manager.json()).toEqual({ enabled: true, pointsPerDollar: 2 });
    const bad = await call('PUT', '/v1/loyalty/settings', staff.manager.headers, {
      enabled: true,
      pointsPerDollar: 0,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('a cashier records the yes and reads the balance, but cannot correct it; a manager can', async () => {
    const url = `/v1/loyalty/customers/${customerId}`;
    const before = await call('GET', url, staff.cashier.headers, undefined, null);
    expect(LoyaltyAccountSchema.parse(before.json())).toMatchObject({ member: false, balance: 0 });
    const join = await call('POST', `${url}/join`, staff.cashier.headers, {});
    expect(join.statusCode).toBe(200);
    expect(join.json()).toMatchObject({ member: true, joinedAt: clock.nowIso() });
    const noKey = await call('POST', `${url}/join`, staff.cashier.headers, {}, null);
    expect(noKey.statusCode).toBe(400);

    const cashier = await call('POST', `${url}/adjust`, staff.cashier.headers, {
      points: 10,
      reason: 'Goodwill',
    });
    expect(cashier.statusCode).toBe(403);

    const first = await call(
      'POST',
      `${url}/adjust`,
      staff.manager.headers,
      { points: 10, reason: 'Goodwill' },
      'adjust-once',
    );
    expect(first.statusCode).toBe(201);
    const replay = await call(
      'POST',
      `${url}/adjust`,
      staff.manager.headers,
      { points: 10, reason: 'Goodwill' },
      'adjust-once',
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const after = LoyaltyAccountSchema.parse(
      (await call('GET', url, staff.cashier.headers, undefined, null)).json(),
    );
    expect(after.balance).toBe(10);
    expect(after.entries).toHaveLength(1);
    // A cashier reads the balance and history but not a manager's free-text reason or who
    // made the correction: those go only to someone who may make corrections.
    expect(after.entries[0]).not.toHaveProperty('reason');
    expect(after.entries[0]).not.toHaveProperty('employeeId');
    expect(after.entries[0]).toMatchObject({ kind: 'ADJUST', points: 10 });
    const managerView = LoyaltyAccountSchema.parse(
      (await call('GET', url, staff.manager.headers, undefined, null)).json(),
    );
    expect(managerView.entries[0]).toMatchObject({
      kind: 'ADJUST',
      reason: 'Goodwill',
      employeeId: staff.manager.employeeId,
    });
    // The adjust answer goes to the manager who made it: with the reason.
    expect(first.json<{ entries: unknown[] }>().entries[0]).toMatchObject({ reason: 'Goodwill' });

    const tooMuch = await call('POST', `${url}/adjust`, staff.manager.headers, {
      points: -11,
      reason: 'Over',
    });
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.json()).toMatchObject({ error: { code: 'LOYALTY_BALANCE_TOO_LOW' } });
    const zero = await call('POST', `${url}/adjust`, staff.manager.headers, {
      points: 0,
      reason: 'Nothing',
    });
    expect(zero.statusCode).toBe(400);

    const leave = await call('POST', `${url}/leave`, staff.cashier.headers, {});
    expect(leave.json()).toMatchObject({ member: false, balance: 10 });
    // The join/leave answer to a cashier leaves them out too.
    const left = LoyaltyAccountSchema.parse(leave.json());
    expect(left.entries[0]).not.toHaveProperty('reason');
    expect(left.entries[0]).not.toHaveProperty('employeeId');
    const missing = await call(
      'GET',
      `/v1/loyalty/customers/${systemIdGen.next()}`,
      staff.cashier.headers,
      undefined,
      null,
    );
    expect(missing.statusCode).toBe(404);
  });

  it('settling by hand is for managers; an unknown order is not found', async () => {
    const order = systemIdGen.next();
    const cashier = await call(
      'POST',
      `/v1/loyalty/orders/${order}/settle`,
      staff.cashier.headers,
      undefined,
      null,
    );
    expect(cashier.statusCode).toBe(403);
    const manager = await call(
      'POST',
      `/v1/loyalty/orders/${order}/settle`,
      staff.manager.headers,
      undefined,
      null,
    );
    expect(manager.statusCode).toBe(404);
    expect(manager.json()).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });
  });

  it("the customer's data export lists the loyalty part", async () => {
    const res = await call(
      'GET',
      `/v1/customers/${customerId}/privacy-export`,
      staff.manager.headers,
      undefined,
      null,
    );
    expect(res.statusCode).toBe(200);
    // The admin parses the export strictly: the loyalty part must fit the contract.
    const data = CustomerExportSchema.parse(res.json());
    expect(data.loyalty).toMatchObject({
      member: false,
      balance: 10,
      memberships: [{ action: 'LEAVE' }, { action: 'JOIN' }],
      entries: [{ kind: 'ADJUST', points: 10, reason: 'Goodwill' }],
    });
  });
});
