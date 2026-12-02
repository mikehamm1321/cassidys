import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  IncomingCallDetailsSchema,
  IncomingCallSchema,
  RecentCallsSchema,
} from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('guarded caller-ID simulator and customer reads', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const location = systemIdGen.next(),
    other = systemIdGen.next();
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const input = {
    externalId: 'synthetic-1',
    lineLabel: 'Line 1',
    occurredAt: clock.now().toISOString(),
    caller: { kind: 'NUMBER', phone: '(831) 555-0188' },
  };
  let key = 0;
  const post = (payload = input, headers = staff.owner.headers, idempotency = `call-${++key}`) =>
    app.inject({
      method: 'POST',
      url: '/v1/integrations/caller-id',
      payload,
      headers: { ...headers, 'idempotency-key': idempotency },
    });
  const get = (url: string, headers = staff.cashier.headers) =>
    app.inject({ method: 'GET', url, headers });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_calls'),
    });
    await resetAndMigrate(db);
    for (const id of [location, other])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id === location ? 'calls_api' : 'foreign_calls',
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'calls_api' }),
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
  it('requires staff, simulator privilege and idempotency', async () => {
    expect((await post(input, {})).statusCode).toBe(401);
    expect((await post(input, staff.cashier.headers)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/integrations/caller-id',
          payload: input,
          headers: staff.owner.headers,
        })
      ).statusCode,
    ).toBe(400);
    expect((await get('/v1/calls/recent', {})).statusCode).toBe(401);
  });
  it('normalizes once, survives HTTP cache removal, rejects changed source content and future time', async () => {
    const response = await post(input, staff.owner.headers, 'durable-call');
    expect(response.statusCode).toBe(201);
    const first = IncomingCallSchema.parse(response.json());
    expect(first.caller).toEqual({ kind: 'NUMBER', phone: '+18315550188' });
    expect((await post(input, staff.owner.headers, 'durable-call')).json()).toEqual(first);
    await db.deleteFrom('idempotency_keys').where('key', '=', 'durable-call').execute();
    expect((await post(input, staff.owner.headers, 'durable-call')).json()).toEqual(first);
    expect((await post({ ...input, lineLabel: 'Changed' })).statusCode).toBe(409);
    expect(
      (await post({ ...input, externalId: 'future', occurredAt: '2026-11-09T20:00:00Z' }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post({ ...input, externalId: 'invalid', caller: { kind: 'NUMBER', phone: '831' } }))
        .statusCode,
    ).toBe(400);
    expect(RecentCallsSchema.parse((await get('/v1/calls/recent')).json()).calls).toEqual([first]);
  });
  it('matches exact current numbers, retains shared matches and excludes foreign customers/calls', async () => {
    const ids: string[] = [];
    for (const [loc, name, phone] of [
      [location, 'A', '+18315550188'],
      [location, 'B', '+18315550188'],
      [location, 'Prefix', '+183155501889'],
      [other, 'Foreign', '+18315550188'],
    ]) {
      const id = systemIdGen.next();
      if (name === 'A' || name === 'B') ids.push(id);
      await db
        .insertInto('customers')
        .values({ id, location_id: loc!, name: name!, notes: '', version: 1 })
        .execute();
      await db
        .insertInto('customer_contacts')
        .values({
          id: systemIdGen.next(),
          location_id: loc!,
          customer_id: id,
          kind: 'PHONE',
          value: phone!,
          label: '',
        })
        .execute();
    }
    const call = IncomingCallSchema.parse((await post()).json());
    const result = IncomingCallDetailsSchema.parse((await get(`/v1/calls/${call.id}`)).json());
    expect(result.matches.customers.map((c) => c.id)).toEqual(ids);
    await db
      .updateTable('customer_contacts')
      .set({ value: '+18315550199' })
      .where('customer_id', '=', ids[0]!)
      .execute();
    expect(
      IncomingCallDetailsSchema.parse(
        (await get(`/v1/calls/${call.id}`)).json(),
      ).matches.customers.map((c) => c.id),
    ).toEqual([ids[1]]);
    await db
      .updateTable('incoming_calls')
      .set({ location_id: other })
      .where('id', '=', call.id)
      .execute();
    expect((await get(`/v1/calls/${call.id}`)).statusCode).toBe(404);
    expect(RecentCallsSchema.parse((await get('/v1/calls/recent')).json()).calls).toEqual([]);
  });
  it('refuses customer reads and cached simulator replies after customer-view permission removal', async () => {
    const payload = { ...input, externalId: 'permission-call' };
    expect((await post(payload, staff.owner.headers, 'permission-call')).statusCode).toBe(201);
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'OWNER')
      .executeTakeFirstOrThrow();
    const permissions = role.permissions;
    await db
      .updateTable('roles')
      .set({ permissions: JSON.stringify(permissions.filter((p) => p !== 'CUSTOMER_VIEW')) })
      .where('id', '=', 'OWNER')
      .execute();
    try {
      expect((await get('/v1/calls/recent', staff.owner.headers)).statusCode).toBe(403);
      expect((await post(payload, staff.owner.headers, 'permission-call')).statusCode).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(permissions) })
        .where('id', '=', 'OWNER')
        .execute();
    }
  });
  it('does not register the simulator in production', async () => {
    const production = buildApp({
      config: loadConfig({ NODE_ENV: 'production', LOCATION_ID: 'calls_api', LOG_LEVEL: 'silent' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    try {
      await production.ready();
      expect(
        (
          await production.inject({
            method: 'POST',
            url: '/v1/integrations/caller-id',
            payload: input,
            headers: { ...staff.owner.headers, 'idempotency-key': 'production' },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await production.close();
    }
  });
});
