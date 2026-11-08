import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CustomerSchema } from '@cassidys/contracts';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer API against PostgreSQL', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    other = systemIdGen.next(),
    id = systemIdGen.next();
  const phoneId = systemIdGen.next(),
    addressId = systemIdGen.next();
  const details = () => ({
    name: 'Synthetic Customer',
    notes: 'Synthetic private note',
    flags: ['VIP'],
    phones: [{ id: phoneId, label: 'Home', number: '(831) 555-0100', primary: true }],
    addresses: [
      {
        id: addressId,
        line1: '100 Test Street',
        city: 'Testville',
        region: 'CA',
        postalCode: '95000',
        country: 'US',
      },
    ],
  });
  let n = 0;
  const create = (
    customerId = id,
    data = details(),
    key = `customer-${++n}`,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method: 'POST',
      url: '/v1/customers',
      payload: { id: customerId, details: data },
      headers: { ...(headers ?? staff.cashier.headers), 'idempotency-key': key },
    });
  const edit = (version: number, data = details(), key = `customer-${++n}`) =>
    app.inject({
      method: 'PATCH',
      url: `/v1/customers/${id}`,
      payload: { expectedVersion: version, details: data },
      headers: { ...staff.cashier.headers, 'idempotency-key': key },
    });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_customers'),
      max: 5,
    });
    await resetAndMigrate(db);
    for (const location of [loc, other])
      await db
        .insertInto('locations')
        .values({
          id: location,
          slug: location === loc ? 'customers_api' : 'foreign_customers',
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'customers_api' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires staff and an idempotency key', async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/v1/customers/search?phone=831' })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/customers',
          headers: staff.cashier.headers,
          payload: { id, details: details() },
        })
      ).statusCode,
    ).toBe(400);
  });
  it('normalizes and saves the aggregate once, with PII-free audit and notification', async () => {
    const first = await create(id, details(), 'customer-create');
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ customerId: id, version: 1 });
    expect((await create(id, details(), 'customer-create')).json()).toEqual(first.json());
    const get = await app.inject({
      method: 'GET',
      url: `/v1/customers/${id}`,
      headers: staff.cashier.headers,
    });
    expect(get.statusCode).toBe(200);
    const customer = CustomerSchema.parse(get.json());
    expect(customer.details.phones[0]?.number).toBe('+18315550100');
    expect(customer.details.addresses[0]?.line1).toBe('100 Test Street');
    const audits = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('target_id', '=', id)
      .execute();
    expect(audits).toHaveLength(1);
    const events = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('event_type', '=', 'customer.changed')
      .execute();
    expect(events).toHaveLength(1);
    for (const value of ['+18315550100', 'Test Street', 'private note', 'Synthetic Customer'])
      expect(JSON.stringify({ audits, events })).not.toContain(value);
  });
  it('replays durably after HTTP cache removal and rejects changed content under the same key', async () => {
    await db.deleteFrom('idempotency_keys').where('key', '=', 'customer-create').execute();
    expect((await create(id, details(), 'customer-create')).json()).toEqual({
      customerId: id,
      version: 1,
    });
    await db.deleteFrom('idempotency_keys').where('key', '=', 'customer-create').execute();
    expect(
      (await create(id, { ...details(), name: 'Different' }, 'customer-create')).statusCode,
    ).toBe(422);
    expect(
      await db.selectFrom('customers').select('id').where('id', '=', id).execute(),
    ).toHaveLength(1);
  });
  it('does not share cached write results between staff principals', async () => {
    const key = 'customer-principal';
    expect(
      (await create(systemIdGen.next(), { ...details(), phones: [], addresses: [] }, key))
        .statusCode,
    ).toBe(201);
    const second = await create(
      systemIdGen.next(),
      { ...details(), phones: [], addresses: [] },
      key,
      staff.manager.headers,
    );
    expect(second.statusCode).toBe(201);
  });
  it('updates with versions and admits only one competing edit', async () => {
    const results = await Promise.all([
      edit(1, { ...details(), notes: 'One' }),
      edit(1, { ...details(), notes: 'Two' }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const current = CustomerSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    );
    expect(current.version).toBe(2);
    expect(['One', 'Two']).toContain(current.details.notes);
  });
  it('finds all shared-number matches, accepts prefixes, and excludes other locations', async () => {
    const housemate = systemIdGen.next();
    expect(
      (
        await create(housemate, {
          ...details(),
          phones: [{ ...details().phones[0]!, id: systemIdGen.next() }],
          addresses: [],
        })
      ).statusCode,
    ).toBe(201);
    const foreign = systemIdGen.next();
    await db
      .insertInto('customers')
      .values({ id: foreign, location_id: other, name: 'Foreign private' })
      .execute();
    await db
      .insertInto('customer_contacts')
      .values({
        id: systemIdGen.next(),
        customer_id: foreign,
        location_id: other,
        kind: 'PHONE',
        value: '+18315550100',
      })
      .execute();
    for (const query of ['831', '(831) 555-0100', '+18315550100']) {
      const response = await app.inject({
        method: 'GET',
        url: `/v1/customers/search?phone=${encodeURIComponent(query)}`,
        headers: staff.cashier.headers,
      });
      expect(response.statusCode).toBe(200);
      const found = response.json<{ customers: { id: string }[]; truncated: boolean }>();
      expect(found.customers.map((c) => c.id).sort()).toEqual([id, housemate].sort());
      expect(found.truncated).toBe(false);
      expect(response.body).not.toContain('Foreign private');
    }
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${foreign}`,
          headers: staff.cashier.headers,
        })
      ).statusCode,
    ).toBe(404);
  });
  it('rejects duplicate normalized phones and rolls back a foreign child-ID collision', async () => {
    const data = details();
    expect(
      (
        await edit(2, {
          ...data,
          phones: [
            ...data.phones,
            { ...data.phones[0]!, id: systemIdGen.next(), number: '+18315550100', primary: false },
          ],
        })
      ).statusCode,
    ).toBe(400);
    const colliding = await create(systemIdGen.next(), details());
    expect(colliding.statusCode).toBe(409);
    expect(colliding.body).not.toContain('100 Test Street');
    const foreignCustomer = systemIdGen.next(),
      foreignAddress = systemIdGen.next();
    await db
      .insertInto('customers')
      .values({ id: foreignCustomer, location_id: other, name: 'Foreign synthetic' })
      .execute();
    await db
      .insertInto('customer_addresses')
      .values({
        id: foreignAddress,
        customer_id: foreignCustomer,
        location_id: other,
        line1: 'Private foreign address',
        city: 'Testville',
        region: 'CA',
        postal_code: '95000',
        country: 'US',
      })
      .execute();
    expect(
      (
        await edit(2, {
          ...data,
          name: 'Must roll back',
          addresses: data.addresses.map((a) => ({ ...a, id: foreignAddress })),
        })
      ).statusCode,
    ).toBe(409);
    const current = CustomerSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    );
    expect(current.version).toBe(2);
    expect(current.details.addresses).toHaveLength(1);
    expect(current.details.name).toBe('Synthetic Customer');
    expect(current.details.addresses[0]?.id).toBe(addressId);
  });
  it('bounds prefix searches and labels truncated results', async () => {
    for (let i = 0; i < 21; i++) {
      const response = await create(systemIdGen.next(), {
        ...details(),
        name: `Synthetic search ${String(i).padStart(2, '0')}`,
        addresses: [],
        phones: [
          {
            id: systemIdGen.next(),
            label: 'Test',
            number: `83155502${String(i).padStart(2, '0')}`,
            primary: true,
          },
        ],
      });
      expect(response.statusCode).toBe(201);
    }
    const response = await app.inject({
      method: 'GET',
      url: '/v1/customers/search?phone=83155502',
      headers: staff.cashier.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ customers: unknown[]; truncated: boolean }>().customers).toHaveLength(
      20,
    );
    expect(response.json<{ truncated: boolean }>().truncated).toBe(true);
  });
  it('saves changed flags and contact removal atomically without changing old command replies', async () => {
    const result = await edit(
      2,
      { ...details(), flags: ['NO_DELIVERY'], addresses: [] },
      'customer-flags',
    );
    expect(result.statusCode).toBe(200);
    const customer = CustomerSchema.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${id}`,
          headers: staff.cashier.headers,
        })
      ).json(),
    );
    expect(customer.version).toBe(3);
    expect(customer.details.flags).toEqual(['NO_DELIVERY']);
    expect(customer.details.addresses).toEqual([]);
    await db.deleteFrom('idempotency_keys').where('key', '=', 'customer-create').execute();
    expect((await create(id, details(), 'customer-create')).json()).toEqual({
      customerId: id,
      version: 1,
    });
    expect(
      CustomerSchema.parse(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/customers/${id}`,
            headers: staff.cashier.headers,
          })
        ).json(),
      ).version,
    ).toBe(3);
  });
  it('rejects incomplete searches and unsupported phone data with safe messages', async () => {
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/customers/search?phone=83',
          headers: staff.cashier.headers,
        })
      ).statusCode,
    ).toBe(400);
    const response = await create(systemIdGen.next(), {
      ...details(),
      phones: details().phones.map((p) => ({ ...p, number: '8315550100 ext 9' })),
      addresses: [],
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('8315550100');
  });
  it('rejects another location session before reading, saving or touching its session', async () => {
    const foreignApp = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'foreign_customers' }),
      db,
      outbox: { enabled: false },
    });
    await foreignApp.ready();
    try {
      const foreignStaff = await seedStaff(db, foreignApp, other);
      const counts = async () => ({
        customers: (await db.selectFrom('customers').select('id').execute()).length,
        audit: (await db.selectFrom('audit_logs').select('id').execute()).length,
        outbox: (await db.selectFrom('outbox_events').select('id').execute()).length,
      });
      const before = await counts();
      const read = await app.inject({
        method: 'GET',
        url: `/v1/customers/${id}`,
        headers: foreignStaff.cashier.headers,
      });
      const search = await app.inject({
        method: 'GET',
        url: '/v1/customers/search?phone=831',
        headers: foreignStaff.cashier.headers,
      });
      const created = await create(
        systemIdGen.next(),
        { ...details(), phones: [], addresses: [] },
        'foreign-create',
        foreignStaff.cashier.headers,
      );
      const changed = await app.inject({
        method: 'PATCH',
        url: `/v1/customers/${id}`,
        headers: { ...foreignStaff.cashier.headers, 'idempotency-key': 'foreign-edit' },
        payload: { expectedVersion: 3, details: details() },
      });
      for (const response of [read, search, created, changed]) {
        expect(response.statusCode).toBe(401);
        expect(response.body).not.toContain('Synthetic Customer');
      }
      expect(await counts()).toEqual(before);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/customers/${id}`,
            headers: staff.cashier.headers,
          })
        ).statusCode,
      ).toBe(200);
    } finally {
      await foreignApp.close();
    }
  });
  it('does not grant kitchen-only staff access to customer records', async () => {
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/customers/search?phone=831',
          headers: staff.cashier.headers,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await create(systemIdGen.next(), { ...details(), phones: [], addresses: [] })).statusCode,
    ).toBe(403);
    await db
      .updateTable('employees')
      .set({ role_id: 'CASHIER' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
  });
});
