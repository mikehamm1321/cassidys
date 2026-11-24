import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Customer } from '@cassidys/contracts';
import type { FastifyInstance } from 'fastify';
import { createDb, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen, type Geocoder } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('saved-address lookup API', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const location = systemIdGen.next(),
    customerId = systemIdGen.next(),
    addressId = systemIdGen.next();
  const provider: Geocoder = {
    name: 'synthetic',
    storage: 'PERMANENT_ALLOWED',
    freshForSeconds: 60,
    locate: vi.fn<Geocoder['locate']>().mockResolvedValue({
      kind: 'MATCH',
      coordinates: { latitude: 36.9, longitude: -121.7 },
      precision: 'ROOFTOP',
    }),
  };
  let nextKey = 0;
  const lookup = (
    body: object = { expectedVersion: 1 },
    id = customerId,
    addr = addressId,
    headers?: Record<string, string>,
    key = `geo-${++nextKey}`,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/customers/${id}/addresses/${addr}/locate`,
      headers: { ...(headers ?? staff.cashier.headers), 'idempotency-key': key },
      payload: body,
    });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_geocoding'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'geo_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'geo_api' }),
      db,
      geocoder: provider,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location);
    const response = await app.inject({
      method: 'POST',
      url: '/v1/customers',
      headers: { ...staff.cashier.headers, 'idempotency-key': 'geo-customer-fixture' },
      payload: {
        id: customerId,
        details: {
          name: 'Synthetic private name',
          notes: 'Private CRM note',
          addresses: [
            {
              id: addressId,
              line1: '100 Synthetic Street',
              city: 'Testville',
              region: 'CA',
              postalCode: '95000',
              country: 'US',
              instructions: 'Private gate code',
            },
          ],
        },
      },
    });
    expect(response.statusCode).toBe(201);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires an authorized staff session, matching version/contact, and strict server-resolved input', async () => {
    expect((await lookup(undefined, customerId, addressId, {})).statusCode).toBe(401);
    expect((await lookup({ expectedVersion: 9 })).statusCode).toBe(409);
    expect((await lookup(undefined, systemIdGen.next())).statusCode).toBe(404);
    expect((await lookup(undefined, customerId, systemIdGen.next())).statusCode).toBe(404);
    expect((await lookup({ expectedVersion: 1, latitude: 0, longitude: 0 })).statusCode).toBe(400);
    expect(provider.locate).not.toHaveBeenCalled();
  });
  it('requires a replay key and rejects customers belonging to another location', async () => {
    const noKey = await app.inject({
      method: 'POST',
      url: `/v1/customers/${customerId}/addresses/${addressId}/locate`,
      headers: staff.cashier.headers,
      payload: { expectedVersion: 1 },
    });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    const other = systemIdGen.next(),
      foreignId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: other,
        slug: other,
        name: 'Other synthetic location',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: foreignId, location_id: other, name: 'Foreign synthetic customer' })
      .execute();
    expect((await lookup(undefined, foreignId)).statusCode).toBe(404);
    expect(provider.locate).not.toHaveBeenCalled();
  });
  it('sends only saved address fields and replays without duplicate provider calls', async () => {
    const response = await lookup(undefined, customerId, addressId, undefined, 'geo-replay');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      customerId,
      customerVersion: 1,
      addressId,
      location: { status: 'MATCH', source: 'PROVIDER', stale: false },
    });
    expect(
      (await lookup(undefined, customerId, addressId, undefined, 'geo-replay')).json(),
    ).toEqual(response.json());
    expect(provider.locate).toHaveBeenCalledOnce();
    const input = vi.mocked(provider.locate).mock.calls[0]?.[0];
    expect(input).toEqual({
      line1: '100 Synthetic Street',
      line2: '',
      city: 'Testville',
      region: 'CA',
      postalCode: '95000',
      country: 'US',
    });
    expect(JSON.stringify(input)).not.toContain('Private');
  });
  it('does not serve a cached private lookup after the staff role loses CRM access', async () => {
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    try {
      expect(
        (await lookup(undefined, customerId, addressId, undefined, 'geo-replay')).statusCode,
      ).toBe(403);
    } finally {
      await db
        .updateTable('employees')
        .set({ role_id: 'CASHIER' })
        .where('id', '=', staff.cashier.employeeId)
        .execute();
    }
  });
  // N-9 (review B2): the unit is not part of the lookup's identity (it is never sent to the
  // provider), so a flat added to the same street address keeps the building's position. This
  // test used a new unit as its "edited address"; a different street number is one.
  it('uses persisted coordinates after restart without a provider: kept for a new unit, not reused for another street address', async () => {
    await app.close();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'geo_api' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    const response = await lookup();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      customerVersion: 1,
      location: { status: 'MATCH', source: 'CACHE', stale: false },
    });
    const edit = async (expectedVersion: number, change: { line1?: string; line2?: string }) => {
      const current = (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${customerId}`,
          headers: staff.cashier.headers,
        })
      ).json<Customer>();
      const changed = await app.inject({
        method: 'PATCH',
        url: `/v1/customers/${customerId}`,
        headers: {
          ...staff.cashier.headers,
          'idempotency-key': `geocode-address-edit-${String(expectedVersion)}`,
        },
        payload: {
          expectedVersion,
          details: {
            ...current.details,
            addresses: current.details.addresses.map((address) => ({ ...address, ...change })),
          },
        },
      });
      expect(changed.statusCode).toBe(200);
    };
    // The same building, a flat added: the stored position still serves it.
    await edit(1, { line2: 'Apt 9' });
    expect((await lookup({ expectedVersion: 1 })).statusCode).toBe(409);
    const sameBuilding = await lookup({ expectedVersion: 2 });
    expect(sameBuilding.statusCode).toBe(200);
    expect(sameBuilding.json()).toMatchObject({
      customerVersion: 2,
      location: { status: 'MATCH', source: 'CACHE', stale: false },
    });
    // Another street address: nothing stored for it, and no provider to ask.
    await edit(2, { line1: '200 Synthetic Street' });
    const afterEdit = await lookup({ expectedVersion: 3 });
    expect(afterEdit.statusCode).toBe(200);
    expect(afterEdit.json()).toMatchObject({
      customerVersion: 3,
      location: { status: 'UNRESOLVED', reason: 'NOT_CONFIGURED' },
    });
    expect(provider.locate).not.toHaveBeenCalled();
  });
});
