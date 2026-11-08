import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  Customer,
  CustomerInput,
  DeliveryPreview,
  MenuDocumentInput,
  OrderSnapshot,
} from '@cassidys/contracts';
import { createDb, CustomerStore, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen, type Geocoder } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('saved-order delivery preview', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menus: MenuStore, crm: CustomerStore;
  let menu: MenuDocumentInput;
  const locationId = systemIdGen.next(),
    clock = fakeClock('2026-11-08T20:00:00.000Z');
  const provider: Geocoder = {
    name: 'synthetic-delivery',
    storage: 'PERMANENT_ALLOWED',
    freshForSeconds: 1,
    locate: vi.fn(),
  };
  let key = 0;
  const post = (url: string, payload: object, headers?: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...(headers ?? staff.cashier.headers), 'idempotency-key': `delivery-${++key}` },
    });
  const preview = (order: OrderSnapshot, extra: object = {}, headers?: Record<string, string>) =>
    post(
      `/v1/orders/${order.id}/delivery-preview`,
      { expectedRevision: order.revision, ...extra },
      headers,
    );
  const save = async (profile: Customer, details: CustomerInput) =>
    crm.save({
      id: profile.id,
      locationId,
      expectedVersion: profile.version,
      details,
      key: `crm-${++key}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
    });
  const draft = async (
    options: { noAddress?: boolean; blocked?: boolean; noFood?: boolean } = {},
  ) => {
    const customerId = systemIdGen.next(),
      addressId = systemIdGen.next();
    await crm.save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `crm-${++key}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Synthetic delivery customer',
        notes: 'PRIVATE NEVER SEND',
        phones: [],
        flags: options.blocked ? ['NO_DELIVERY'] : [],
        addresses: options.noAddress
          ? []
          : [
              {
                id: addressId,
                label: 'Home',
                line1: `${key} Synthetic Street`,
                line2: 'Unit 2',
                city: 'Testville',
                region: 'CA',
                postalCode: '95076',
                country: 'US',
                instructions: 'PRIVATE SIDE DOOR',
                primary: true,
              },
            ],
      },
    });
    let response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: options.noFood
          ? []
          : [
              {
                lineId: 'meal',
                itemId: 'pizza_cheese',
                variantId: 'large',
                quantity: 1,
                modifiers: [],
              },
            ],
        couponCodes: [],
      },
    });
    expect(response.statusCode).toBe(201);
    const created = response.json<OrderSnapshot>();
    response = await post(`/v1/orders/${created.id}/revise`, {
      expectedRevision: created.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: {
            customerId,
            customerVersion: 1,
            ...(options.noAddress ? {} : { addressId }),
          },
        },
      ],
    });
    expect(response.statusCode).toBe(200);
    return response.json<OrderSnapshot>();
  };
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_delivery'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'delivery_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    menus = new MenuStore(db, clock, systemIdGen);
    menu = placeholderMenuInput(locationId);
    menu.hours = {};
    menu.taxCategories = menu.taxCategories.map((category) => ({ ...category, rateBps: 0 }));
    menu.delivery = {
      feeTaxable: false,
      zones: [
        {
          id: 'synthetic',
          name: 'Synthetic',
          feeCents: 300,
          minimumSubtotalCents: 1500,
          shape: {
            kind: 'POLYGON',
            points: [
              [0, 0],
              [2, 0],
              [2, 2],
              [0, 2],
            ],
          },
        },
      ],
    };
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'delivery_api' }),
      db,
      clock,
      geocoder: provider,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
    crm = new CustomerStore(db, clock, systemIdGen);
  });
  beforeEach(() => {
    vi.mocked(provider.locate)
      .mockReset()
      .mockResolvedValue({
        kind: 'MATCH',
        coordinates: { longitude: 1, latitude: 1 },
        precision: 'ROOFTOP',
      });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('quotes delivery from the attached address and pinned menu without changing the pickup draft or sending private fields', async () => {
    const order = await draft();
    const response = await preview(order);
    expect(response.statusCode).toBe(200);
    const result = response.json<DeliveryPreview>();
    expect(result.eligibility).toEqual({
      status: 'MATCH',
      zoneId: 'synthetic',
      zoneName: 'Synthetic',
      feeCents: 300,
      minimumSubtotalCents: 1500,
    });
    expect(result.quote).toMatchObject({
      ok: true,
      subtotalCents: 1599,
      feeCents: 300,
      taxCents: 0,
      totalCents: 1899,
    });
    expect(result.menuVersionId).toBe(order.menuVersionId);
    expect(await app.orders?.get(order.id)).toEqual(order);
    const [address] = vi.mocked(provider.locate).mock.calls[0] ?? [];
    expect(Object.keys(address ?? {}).sort()).toEqual([
      'city',
      'country',
      'line1',
      'line2',
      'postalCode',
      'region',
    ]);
    expect(JSON.stringify(address)).not.toContain('PRIVATE');
    const cached = await preview(order);
    expect(cached.json<DeliveryPreview>().location).toMatchObject({
      source: 'CACHE',
      stale: false,
    });
    expect(provider.locate).toHaveBeenCalledOnce();
  });
  it('returns a minimum-order error from the hub engine instead of an invented delivery total', async () => {
    const response = await preview(await draft({ noFood: true }));
    expect(response.statusCode).toBe(200);
    expect(response.json<DeliveryPreview>().quote).toMatchObject({
      ok: false,
      errors: [expect.objectContaining({ code: 'BELOW_DELIVERY_MINIMUM' })],
    });
  });
  it('distinguishes outside, imprecise, absent and blocked addresses without mutating orders', async () => {
    vi.mocked(provider.locate).mockResolvedValueOnce({
      kind: 'MATCH',
      coordinates: { longitude: 3, latitude: 3 },
      precision: 'ROOFTOP',
    });
    expect((await preview(await draft())).json<DeliveryPreview>().eligibility).toEqual({
      status: 'OUTSIDE',
    });
    vi.mocked(provider.locate).mockResolvedValueOnce({
      kind: 'MATCH',
      coordinates: { longitude: 1, latitude: 1 },
      precision: 'POSTAL',
    });
    expect((await preview(await draft())).json<DeliveryPreview>().eligibility).toEqual({
      status: 'BLOCKED',
      reason: 'IMPRECISE_LOCATION',
    });
    expect(
      (await preview(await draft({ noAddress: true }))).json<DeliveryPreview>().eligibility,
    ).toEqual({ status: 'BLOCKED', reason: 'ADDRESS_REQUIRED' });
    expect(
      (await preview(await draft({ blocked: true }))).json<DeliveryPreview>().eligibility,
    ).toEqual({ status: 'BLOCKED', reason: 'NO_DELIVERY' });
  });
  it('uses last-known coordinates when the provider is offline and clearly marks stale evidence', async () => {
    const order = await draft();
    expect((await preview(order)).json<DeliveryPreview>().location).toMatchObject({ stale: false });
    clock.advance(2000);
    vi.mocked(provider.locate).mockRejectedValue(new Error('Synthetic provider offline'));
    const response = await preview(order);
    expect(response.statusCode).toBe(200);
    expect(response.json<DeliveryPreview>()).toMatchObject({
      eligibility: { status: 'MATCH' },
      location: { source: 'CACHE', stale: true },
      quote: { ok: true, totalCents: 1899 },
    });
  });
  it('rejects missing auth, stale target/customer and caller-supplied coordinates or cheaper zone', async () => {
    const order = await draft();
    expect((await preview(order, {}, {})).statusCode).toBe(401);
    expect(
      (
        await preview(order, {
          coordinates: { longitude: 1, latitude: 1 },
          deliveryZoneId: 'cheap',
        })
      ).statusCode,
    ).toBe(400);
    expect((await preview({ ...order, revision: order.revision + 1 })).statusCode).toBe(409);
    const profile = await crm.get(locationId, order.customer?.customerId ?? '');
    if (!profile) throw new Error('Missing customer');
    await save(profile, { ...profile.details, name: 'Changed profile' });
    expect((await preview(order)).json()).toMatchObject({
      error: { code: 'CUSTOMER_VERSION_CONFLICT' },
    });
  });
  it('requires CRM permission for authenticated kitchen staff', async () => {
    const order = await draft();
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    try {
      expect((await preview(order)).statusCode).toBe(403);
      expect(provider.locate).not.toHaveBeenCalled();
    } finally {
      await db
        .updateTable('employees')
        .set({ role_id: 'CASHIER' })
        .where('id', '=', staff.cashier.employeeId)
        .execute();
    }
  });
  it('does not expose a different location order or call its address provider', async () => {
    const foreignId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: foreignId,
        slug: 'delivery_foreign',
        name: 'Synthetic foreign',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await menus.saveDraft(foreignId, { ...menu, locationId: foreignId }, { updatedBy: null });
    await menus.publish(foreignId);
    const foreignApp = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'delivery_foreign' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    try {
      await foreignApp.ready();
      const foreignStaff = await seedStaff(db, foreignApp, foreignId, clock.now());
      const response = await foreignApp.inject({
        method: 'POST',
        url: '/v1/orders',
        headers: { ...foreignStaff.cashier.headers, 'idempotency-key': 'foreign-draft' },
        payload: {
          channel: 'COUNTER',
          fulfillment: { type: 'PICKUP' },
          cart: { lines: [], couponCodes: [] },
        },
      });
      expect(response.statusCode).toBe(201);
      expect((await preview(response.json<OrderSnapshot>())).statusCode).toBe(404);
      expect(provider.locate).not.toHaveBeenCalled();
    } finally {
      await foreignApp.close();
    }
  });
  it('requires a selected customer and refuses sent orders', async () => {
    const response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [], couponCodes: [] },
    });
    expect(response.statusCode).toBe(201);
    expect(
      (await preview(response.json<OrderSnapshot>())).json<DeliveryPreview>().eligibility,
    ).toEqual({ status: 'BLOCKED', reason: 'CUSTOMER_REQUIRED' });
    const order = await draft();
    const submitted = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: order.revision,
    });
    expect(submitted.statusCode).toBe(200);
    expect((await preview(submitted.json<OrderSnapshot>())).json()).toMatchObject({
      error: { code: 'DELIVERY_DRAFT_REQUIRED' },
    });
    expect(provider.locate).not.toHaveBeenCalled();
  });
  it('saves an incomplete delivery draft and later meal edits, but refuses submission until the hub can price it', async () => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
      cart: { lines: [], couponCodes: [] },
    });
    expect(created.statusCode).toBe(201);
    const order = created.json<OrderSnapshot>();
    expect(order.quote).toMatchObject({
      ok: false,
      errors: [expect.objectContaining({ code: 'OUT_OF_ZONE' })],
    });
    const edited = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [
        {
          type: 'LineAdded',
          line: {
            lineId: 'pending-food',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
          },
        },
      ],
    });
    expect(edited.statusCode).toBe(200);
    const pending = edited.json<OrderSnapshot>();
    expect(pending.cart.lines).toHaveLength(1);
    expect(pending.quote.ok).toBe(false);
    const refused = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: pending.revision,
    });
    expect(refused.statusCode).toBe(422);
    expect(await app.orders?.get(order.id)).toEqual(pending);
    const cancelled = await post(`/v1/orders/${order.id}/cancel`, {
      expectedRevision: pending.revision,
      reason: 'Synthetic incomplete order',
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<OrderSnapshot>()).toMatchObject({
      fulfillmentStatus: 'CANCELLED',
      quote: { ok: false },
    });
  });
  it('discards a provider reply when another terminal revises the draft', async () => {
    const order = await draft();
    vi.mocked(provider.locate).mockImplementationOnce(async () => {
      const response = await post(`/v1/orders/${order.id}/revise`, {
        expectedRevision: order.revision,
        events: [
          {
            type: 'FulfillmentSet',
            fulfillment: { type: 'PICKUP', note: 'Changed while looking up address' },
          },
        ],
      });
      expect(response.statusCode).toBe(200);
      return { kind: 'MATCH', coordinates: { longitude: 1, latitude: 1 }, precision: 'ROOFTOP' };
    });
    expect((await preview(order)).json()).toMatchObject({
      error: { code: 'ORDER_REVISION_CONFLICT' },
    });
    expect((await app.orders?.get(order.id))?.revision).toBe(order.revision + 1);
  });
  it('preserves pinned fees and handles postal-only, overlapping and unconfigured areas without guessing', async () => {
    const pinned = await draft();
    const publish = async (delivery: MenuDocumentInput['delivery']) => {
      await menus.saveDraft(locationId, { ...menu, delivery }, { updatedBy: null });
      await menus.publish(locationId);
    };
    try {
      await publish({
        zones: [
          {
            id: 'postal',
            name: 'Synthetic postal area',
            feeCents: 500,
            minimumSubtotalCents: 0,
            shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
          },
        ],
      });
      const postal = await preview(await draft());
      expect(postal.json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'MATCH', zoneId: 'postal' },
        location: null,
        quote: { ok: true, feeCents: 500, totalCents: 2099 },
      });
      expect(provider.locate).not.toHaveBeenCalled();
      expect((await preview(pinned)).json<DeliveryPreview>().quote).toMatchObject({
        ok: true,
        feeCents: 300,
      });
      const zone = menu.delivery?.zones?.[0];
      if (!zone) throw new Error('Missing zone fixture');
      await publish({ zones: [zone, { ...zone, id: 'overlap', feeCents: 500 }] });
      expect((await preview(await draft())).json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'AMBIGUOUS', zoneIds: ['overlap', 'synthetic'] },
        quote: null,
      });
      await publish({ zones: [{ ...zone, shape: { kind: 'RADIUS_MILES', miles: 3 } }] });
      expect((await preview(await draft())).json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'BLOCKED', reason: 'ZONE_CONFIGURATION' },
        quote: null,
      });
    } finally {
      await publish(menu.delivery);
    }
  });
  it('discards a provider reply if the attached customer changes while the lookup is in flight', async () => {
    const order = await draft();
    vi.mocked(provider.locate).mockImplementationOnce(async () => {
      const profile = await crm.get(locationId, order.customer?.customerId ?? '');
      if (!profile) throw new Error('Missing customer');
      await save(profile, { ...profile.details, flags: ['NO_DELIVERY'] });
      return { kind: 'MATCH', coordinates: { longitude: 1, latitude: 1 }, precision: 'ROOFTOP' };
    });
    expect((await preview(order)).json()).toMatchObject({
      error: { code: 'CUSTOMER_VERSION_CONFLICT' },
    });
    expect(await app.orders?.get(order.id)).toEqual(order);
  });
});
