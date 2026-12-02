import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  Customer,
  CustomerInput,
  DeliveryPreview,
  MenuDocumentInput,
  OrderSnapshot,
  RepeatPreview,
} from '@cassidys/contracts';
import {
  createDb,
  CustomerStore,
  MenuStore,
  OrderStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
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
        // Q-67: the pickup drafts here are sent, and a staff pickup needs a phone.
        phones: [
          {
            id: systemIdGen.next(),
            label: '',
            number: `+1559555${String(1000 + key).slice(-4)}`,
            primary: true,
          },
        ],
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
    // Note 9: one zone and no pocket, so staff may confirm this one on the map.
    expect((await preview(await draft())).json<DeliveryPreview>().eligibility).toEqual({
      status: 'BLOCKED',
      reason: 'IMPRECISE_LOCATION',
      confirmable: true,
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
    const foreignMenu = await menus.publish(foreignId);
    const forgedMenu = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
      menuVersionId: foreignMenu.id,
      cart: { lines: [], couponCodes: [] },
    });
    expect(forgedMenu.statusCode).toBe(404);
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
      errors: [
        expect.objectContaining({
          code: 'DELIVERY_UNRESOLVED',
          message: 'Select a customer and delivery address.',
        }),
      ],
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
  it('refuses an address inside a no-delivery shape and uses the first listed zone only when the menu says so (ADR-0017)', async () => {
    const publish = async (delivery: MenuDocumentInput['delivery']) => {
      await menus.saveDraft(locationId, { ...menu, delivery }, { updatedBy: null });
      await menus.publish(locationId);
    };
    const zone = menu.delivery?.zones?.[0];
    if (!zone) throw new Error('Missing zone fixture');
    // The synthetic address sits at 1, 1: inside the zone and inside this pocket.
    const pocket = {
      id: 'pocket',
      name: 'Synthetic pocket',
      points: [
        [0.5, 0.5],
        [1.5, 0.5],
        [1.5, 1.5],
        [0.5, 1.5],
      ] as [number, number][],
    };
    try {
      await publish({ zones: [zone], noDeliveryAreas: [pocket] });
      expect((await preview(await draft())).json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'OUTSIDE' },
        quote: null,
      });
      await publish({ zones: [zone], noDeliveryAreas: [{ ...pocket, active: false }] });
      expect((await preview(await draft())).json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'MATCH', zoneId: 'synthetic' },
        quote: { ok: true, feeCents: 300 },
      });
      // A postal zone alone needs no position; with a pocket the hub must place the address.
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
        noDeliveryAreas: [pocket],
      });
      const cut = (await preview(await draft())).json<DeliveryPreview>();
      expect(cut).toMatchObject({ eligibility: { status: 'OUTSIDE' }, quote: null });
      expect(cut.location).not.toBeNull();
      await publish({
        zones: [{ ...zone, id: 'overlap', feeCents: 500 }, zone],
        overlap: 'FIRST_LISTED',
      });
      expect((await preview(await draft())).json<DeliveryPreview>()).toMatchObject({
        eligibility: { status: 'MATCH', zoneId: 'overlap', feeCents: 500 },
        quote: { ok: true, feeCents: 500 },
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
  const delivery = async (order: OrderSnapshot, zone = 'forged_cheap') => {
    const response = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY', deliveryZoneId: zone } }],
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<OrderSnapshot>();
  };
  it('refuses a discount a delivery draft cannot take at the change, as for pickup (wave 20)', async () => {
    const order = await delivery(await draft());
    const coupon = (code: string) => ({
      type: 'AdjustmentApplied',
      adjustment: { kind: 'COUPON', code },
    });
    const refused = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [coupon('TENOFF'), coupon('SAVE5')],
    });
    expect(refused.statusCode, refused.body).toBe(422);
    const body = refused.json<{
      error: { code: string; details: { errors: { code: string }[] } };
    }>();
    expect(body.error.code).toBe('ORDER_NOT_PRICEABLE');
    expect(body.error.details.errors.map((e) => e.code)).toContain('COUPON_NOT_ELIGIBLE');
    expect((await app.orders?.get(order.id))?.revision).toBe(order.revision);
    // A delivery draft still keeps a problem that is not the discount's: 10% off takes the
    // food under the $15 delivery minimum (1599 - 160 = 1439), which the cashier fixes later.
    const one = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [coupon('TENOFF')],
    });
    expect(one.statusCode, one.body).toBe(200);
    const quote = one.json<OrderSnapshot>().quote;
    expect(quote.ok ? [] : quote.errors.map((e) => e.code)).toEqual(['BELOW_DELIVERY_MINIMUM']);
  });
  it('derives the zone from the saved address, records hub evidence and replays an identical mutation once', async () => {
    const order = await delivery(await draft());
    expect(order.fulfillment.deliveryZoneId).toBe('synthetic');
    expect(order.quote).toMatchObject({ ok: true, feeCents: 300, totalCents: 1899 });
    expect(order).toMatchObject({
      delivery: { eligibility: { status: 'MATCH', zoneId: 'synthetic' } },
    });
    const events = await db
      .selectFrom('order_events')
      .select('payload')
      .where('order_id', '=', order.id)
      .execute();
    expect(
      events.some((row) => (row.payload as { type: string }).type === 'DeliveryZoneResolved'),
    ).toBe(true);
    const request = {
      method: 'POST' as const,
      url: `/v1/orders/${order.id}/submit`,
      headers: { ...staff.cashier.headers, 'idempotency-key': `submit-delivery-${++key}` },
      payload: { expectedRevision: order.revision },
    };
    const submitted = await app.inject(request),
      replayed = await app.inject(request);
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(replayed.json()).toEqual(submitted.json());
    expect((await app.orders?.get(order.id))?.revision).toBe(order.revision + 1);
  });
  it('cannot price a forged valid zone without a customer or for a no-delivery customer', async () => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY', deliveryZoneId: 'synthetic' },
      cart: { lines: [], couponCodes: [] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<OrderSnapshot>().fulfillment.deliveryZoneId).toBeUndefined();
    expect(created.json<OrderSnapshot>().quote).toMatchObject({
      ok: false,
      errors: [expect.objectContaining({ code: 'DELIVERY_UNRESOLVED' })],
    });
    const blocked = await delivery(await draft({ blocked: true }), 'synthetic');
    expect(blocked.fulfillment.deliveryZoneId).toBeUndefined();
    expect(blocked.quote).toMatchObject({ ok: false });
    const refused = await post(`/v1/orders/${blocked.id}/submit`, {
      expectedRevision: blocked.revision,
    });
    expect(refused.statusCode).toBe(422);
    expect(await app.orders?.get(blocked.id)).toEqual(blocked);
  });
  it('clears resolved delivery when the selected customer is removed, and rejects stale CRM at submission', async () => {
    const order = await delivery(await draft());
    const removed = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'CustomerSelected', selection: null }],
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json<OrderSnapshot>().quote.ok).toBe(false);
    expect(removed.json<OrderSnapshot>().fulfillment.deliveryZoneId).toBeUndefined();
    const other = await delivery(await draft());
    const profile = await crm.get(locationId, other.customer?.customerId ?? '');
    if (!profile) throw new Error('Missing customer');
    await save(profile, { ...profile.details, flags: ['NO_DELIVERY'] });
    const refused = await post(`/v1/orders/${other.id}/submit`, {
      expectedRevision: other.revision,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: 'CUSTOMER_VERSION_CONFLICT' } });
    expect(await app.orders?.get(other.id)).toEqual(other);
  });
  it('rechecks coordinates at submission and refuses an outside address without a new revision or number', async () => {
    const order = await delivery(await draft());
    expect(order.quote).toMatchObject({ ok: true, feeCents: 300 });
    clock.advance(2000);
    vi.mocked(provider.locate).mockResolvedValue({
      kind: 'MATCH',
      coordinates: { longitude: 3, latitude: 3 },
      precision: 'ROOFTOP',
    });
    const refused = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: order.revision,
    });
    expect(refused.statusCode).toBe(422);
    expect(await app.orders?.get(order.id)).toEqual(order);
  });
  it('rejects customer edits that land after resolution but before the order write commits', async () => {
    const order = await delivery(await draft());
    const profile = await crm.get(locationId, order.customer?.customerId ?? '');
    if (!profile) throw new Error('Missing customer');
    const interception = vi
      .spyOn(OrderStore.prototype, 'revise')
      .mockImplementationOnce(async function (this: OrderStore, ...args) {
        await save(profile, { ...profile.details, flags: ['NO_DELIVERY'] });
        interception.mockRestore();
        return this.revise(...args);
      });
    try {
      const response = await post(`/v1/orders/${order.id}/submit`, {
        expectedRevision: order.revision,
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'CUSTOMER_VERSION_CONFLICT' } });
      expect(await app.orders?.get(order.id)).toEqual(order);
    } finally {
      interception.mockRestore();
    }
  });
  it('rejects a customer change during lookup and never persists stale eligibility', async () => {
    const order = await draft();
    vi.mocked(provider.locate).mockImplementationOnce(async () => {
      const profile = await crm.get(locationId, order.customer?.customerId ?? '');
      if (!profile) throw new Error('Missing customer');
      await save(profile, { ...profile.details, flags: ['NO_DELIVERY'] });
      return { kind: 'MATCH', coordinates: { longitude: 1, latitude: 1 }, precision: 'ROOFTOP' };
    });
    const response = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }],
    });
    expect(response.statusCode).toBe(409);
    expect(await app.orders?.get(order.id)).toEqual(order);
  });
  it('resolves repeat delivery against the new menu and records its fresh zone at confirmation', async () => {
    const sourceDraft = await draft();
    const submitted = await post(`/v1/orders/${sourceDraft.id}/submit`, {
      expectedRevision: sourceDraft.revision,
    });
    expect(submitted.statusCode).toBe(200);
    const source = submitted.json<OrderSnapshot>();
    let target = await draft({ noFood: true });
    const assigned = await post(`/v1/orders/${target.id}/revise`, {
      expectedRevision: target.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: {
            customerId: source.customer?.customerId,
            customerVersion: 1,
            addressId: source.customer?.address?.id,
          },
        },
      ],
    });
    expect(assigned.statusCode).toBe(200);
    target = await delivery(assigned.json<OrderSnapshot>());
    expect(target.quote).toMatchObject({
      ok: false,
      errors: [expect.objectContaining({ code: 'BELOW_DELIVERY_MINIMUM' })],
    });
    try {
      await menus.saveDraft(
        locationId,
        {
          ...menu,
          delivery: {
            zones: [
              {
                id: 'new_postal',
                name: 'New synthetic area',
                feeCents: 700,
                minimumSubtotalCents: 0,
                shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
              },
            ],
          },
        },
        { updatedBy: null },
      );
      const latest = await menus.publish(locationId);
      const previewResponse = await post(`/v1/orders/${target.id}/repeat-preview`, {
        expectedRevision: target.revision,
        sourceOrderId: source.id,
      });
      expect(previewResponse.statusCode, previewResponse.body).toBe(200);
      const reviewed = previewResponse.json<RepeatPreview>();
      expect(reviewed.quote).toMatchObject({ ok: true, feeCents: 700, totalCents: 2299 });
      const confirmed = await post(`/v1/orders/${target.id}/revise`, {
        expectedRevision: target.revision,
        events: [
          {
            type: 'PreviousOrderRepeated',
            sourceOrderId: source.id,
            sourceRevision: source.revision,
            menuVersionId: latest.id,
            previewHash: reviewed.previewHash,
            cart: reviewed.cart,
          },
        ],
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect(confirmed.json<OrderSnapshot>()).toMatchObject({
        menuVersionId: latest.id,
        fulfillment: { type: 'DELIVERY', deliveryZoneId: 'new_postal' },
        quote: { ok: true, feeCents: 700 },
        delivery: {
          menuVersionId: latest.id,
          eligibility: { status: 'MATCH', zoneId: 'new_postal' },
        },
      });
    } finally {
      await menus.saveDraft(locationId, menu, { updatedBy: null });
      await menus.publish(locationId);
    }
  });
  // Owner's note 9 (2026-11-25): an address the hub could not check is not "outside". Staff look
  // at the map and tap Deliver here; the hub prices it with the single zone's fee. The pin never
  // reaches the hub (ADR-0016): the event names only the reason that was overridden.
  const confirmArea = (order: OrderSnapshot, reason = 'LOCATION_UNRESOLVED', idemKey?: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/revise`,
      headers: {
        ...staff.cashier.headers,
        'idempotency-key': idemKey ?? `confirm-${++key}`,
      },
      payload: {
        expectedRevision: order.revision,
        events: [{ type: 'DeliveryAreaConfirmed', reason }],
      },
    });
  const notConfirmable = (response: Awaited<ReturnType<typeof confirmArea>>) => {
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({
      error: { code: 'ORDER_EVENT_INVALID', details: { code: 'DELIVERY_NOT_CONFIRMABLE' } },
    });
  };
  it('note 9: staff confirm an address the lookup could not place, and the order goes on with the zone fee', async () => {
    vi.mocked(provider.locate).mockResolvedValue({ kind: 'NO_MATCH' });
    const order = await delivery(await draft());
    expect(order.delivery?.eligibility).toEqual({
      status: 'BLOCKED',
      reason: 'LOCATION_UNRESOLVED',
      confirmable: true,
    });
    expect(order.quote.ok).toBe(false);
    const idemKey = `confirm-${++key}`;
    const confirmed = await confirmArea(order, 'LOCATION_UNRESOLVED', idemKey);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    const after = confirmed.json<OrderSnapshot>();
    expect(after.delivery?.eligibility).toEqual({
      status: 'MATCH',
      zoneId: 'synthetic',
      zoneName: 'Synthetic',
      feeCents: 300,
      minimumSubtotalCents: 1500,
      confirmedByStaff: true,
    });
    expect(after.delivery?.location).toMatchObject({ status: 'UNRESOLVED' });
    expect(after.fulfillment.deliveryZoneId).toBe('synthetic');
    expect(after.quote).toMatchObject({ ok: true, feeCents: 300, totalCents: 1899 });
    // The audit: who, from which terminal, when, and which reason; never a position.
    const rows = await db
      .selectFrom('order_events')
      .select(['payload', 'employee_id', 'device_id', 'occurred_at'])
      .where('order_id', '=', order.id)
      .where('type', '=', 'DeliveryAreaConfirmed')
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({
      type: 'DeliveryAreaConfirmed',
      reason: 'LOCATION_UNRESOLVED',
    });
    expect(rows[0]?.employee_id).toBe(staff.cashier.employeeId);
    expect(rows[0]?.device_id).toBe(staff.deviceId);
    expect(rows[0]?.occurred_at).toBeTruthy();
    // Sent twice (a lost answer): the same reply, one event, one revision.
    const replayed = await confirmArea(order, 'LOCATION_UNRESOLVED', idemKey);
    expect(replayed.json()).toEqual(confirmed.json());
    expect((await app.orders?.get(order.id))?.revision).toBe(after.revision);
    // Tapped again on the confirmed order: nothing changes in what the customer pays.
    const again = await confirmArea(after);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<OrderSnapshot>().quote).toEqual(after.quote);
    // The confirmation stays through later edits and the send.
    const sent = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: again.json<OrderSnapshot>().revision,
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json<OrderSnapshot>().quote).toMatchObject({ ok: true, feeCents: 300 });
  });
  it('note 9: a confirmation is for that address only, and an imprecise position can be confirmed too', async () => {
    vi.mocked(provider.locate).mockResolvedValue({
      kind: 'MATCH',
      coordinates: { longitude: 1, latitude: 1 },
      precision: 'STREET',
    });
    const order = await delivery(await draft());
    expect(order.delivery?.eligibility).toEqual({
      status: 'BLOCKED',
      reason: 'IMPRECISE_LOCATION',
      confirmable: true,
    });
    // A stale screen: the reason the cashier saw is not the hub's.
    notConfirmable(await confirmArea(order, 'LOCATION_UNRESOLVED'));
    const confirmed = await confirmArea(order, 'IMPRECISE_LOCATION');
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json<OrderSnapshot>().quote).toMatchObject({ ok: true, feeCents: 300 });
    // Another customer (another address) on the order: checked afresh, not confirmed.
    const other = await draft();
    const moved = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: confirmed.json<OrderSnapshot>().revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: {
            customerId: other.customer?.customerId,
            customerVersion: 1,
            addressId: other.customer?.address?.id,
          },
        },
      ],
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json<OrderSnapshot>().delivery?.eligibility).toEqual({
      status: 'BLOCKED',
      reason: 'IMPRECISE_LOCATION',
      confirmable: true,
    });
    expect(moved.json<OrderSnapshot>().quote.ok).toBe(false);
  });
  it('note 9: the hub refuses a confirmation for an address it placed outside', async () => {
    vi.mocked(provider.locate).mockResolvedValue({
      kind: 'MATCH',
      coordinates: { longitude: 3, latitude: 3 },
      precision: 'ROOFTOP',
    });
    const order = await delivery(await draft());
    expect(order.delivery?.eligibility).toEqual({ status: 'OUTSIDE' });
    notConfirmable(await confirmArea(order));
    expect(await app.orders?.get(order.id)).toEqual(order);
  });
  it('note 9: the hub refuses a confirmation with several zones or a no-delivery shape', async () => {
    const publish = async (delivery: MenuDocumentInput['delivery']) => {
      await menus.saveDraft(locationId, { ...menu, delivery }, { updatedBy: null });
      await menus.publish(locationId);
    };
    const zone = menu.delivery?.zones?.[0];
    if (!zone) throw new Error('Missing zone fixture');
    vi.mocked(provider.locate).mockResolvedValue({ kind: 'NO_MATCH' });
    try {
      const far = {
        ...zone,
        id: 'far',
        feeCents: 500,
        shape: {
          kind: 'POLYGON' as const,
          points: [
            [10, 10],
            [12, 10],
            [12, 12],
            [10, 12],
          ] as [number, number][],
        },
      };
      await publish({ zones: [zone, far] });
      const several = await delivery(await draft());
      expect(several.delivery?.eligibility).toEqual({
        status: 'BLOCKED',
        reason: 'LOCATION_UNRESOLVED',
      });
      notConfirmable(await confirmArea(several));
      const pocket = {
        id: 'pocket',
        name: 'Synthetic pocket',
        points: [
          [0.5, 0.5],
          [1.5, 0.5],
          [1.5, 1.5],
          [0.5, 1.5],
        ] as [number, number][],
      };
      await publish({ zones: [zone], noDeliveryAreas: [pocket] });
      const cut = await delivery(await draft());
      expect(cut.delivery?.eligibility).toEqual({
        status: 'BLOCKED',
        reason: 'LOCATION_UNRESOLVED',
      });
      notConfirmable(await confirmArea(cut));
      expect(await app.orders?.get(cut.id)).toEqual(cut);
    } finally {
      await publish(menu.delivery);
    }
  });
  it('redacts delivery coordinates and customer references from restricted reads and lifecycle replies', async () => {
    let order = await delivery(await draft());
    expect(order.delivery?.location).toMatchObject({
      status: 'MATCH',
      coordinates: { longitude: 1, latitude: 1 },
    });
    const submitted = await post(`/v1/orders/${order.id}/submit`, {
      expectedRevision: order.revision,
    });
    expect(submitted.statusCode).toBe(200);
    order = submitted.json<OrderSnapshot>();
    const fired = await post(`/v1/orders/${order.id}/fulfillment`, {
      expectedRevision: order.revision,
      action: 'FIRE',
    });
    expect(fired.statusCode).toBe(200);
    order = fired.json<OrderSnapshot>();
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.cashier.employeeId)
      .execute();
    try {
      const read = await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      });
      expect(read.statusCode).toBe(200);
      expect(read.json<OrderSnapshot>().customer).toBeUndefined();
      expect(read.json<OrderSnapshot>().delivery).toBeUndefined();
      const ready = await post(`/v1/orders/${order.id}/fulfillment`, {
        expectedRevision: order.revision,
        action: 'READY',
      });
      expect(ready.statusCode, ready.body).toBe(200);
      expect(ready.json<OrderSnapshot>().delivery).toBeUndefined();
      expect(ready.json<OrderSnapshot>().customer).toBeUndefined();
    } finally {
      await db
        .updateTable('employees')
        .set({ role_id: 'CASHIER' })
        .where('id', '=', staff.cashier.employeeId)
        .execute();
    }
  });
});
