import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QuoteOkSchema } from '@cassidys/contracts';
import type { FastifyInstance } from 'fastify';
import type { Customer, OrderSnapshot } from '@cassidys/contracts';
import { CustomerStore, createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { replayOrder, systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('order customer attachment', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, crm: CustomerStore, customer: Customer;
  const locationId = systemIdGen.next(),
    otherLocation = systemIdGen.next();
  let nextKey = 0;
  const post = (
    path: string,
    body: object,
    key = `attach-${++nextKey}`,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method: 'POST',
      url: path,
      payload: body,
      headers: { ...(headers ?? staff.cashier.headers), 'idempotency-key': key },
    });
  const draft = async () => {
    const response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(response.statusCode).toBe(201);
    return response.json<OrderSnapshot>();
  };
  const select = (order: OrderSnapshot, selection: unknown, key?: string) =>
    post(
      `/v1/orders/${order.id}/revise`,
      { expectedRevision: order.revision, events: [{ type: 'CustomerSelected', selection }] },
      key,
    );
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_order_customers'),
      max: 5,
    });
    await resetAndMigrate(db);
    for (const id of [locationId, otherLocation])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id === locationId ? 'order_customers' : 'order_customers_other',
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen),
      menu = placeholderMenuInput(locationId);
    menu.hours = {};
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'order_customers' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId);
    crm = new CustomerStore(db, systemClock, systemIdGen);
    const id = systemIdGen.next();
    await crm.save({
      id,
      locationId,
      expectedVersion: 0,
      key: 'fixture',
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Synthetic customer',
        notes: 'Private CRM note',
        flags: ['VIP'],
        phones: [{ id: systemIdGen.next(), label: 'Home', number: '+18315550100', primary: true }],
        addresses: [
          {
            id: systemIdGen.next(),
            label: 'Home',
            line1: '100 Test Street',
            line2: '',
            city: 'Testville',
            region: 'CA',
            postalCode: '95000',
            country: 'US',
            instructions: 'Side door',
            primary: true,
          },
        ],
      },
    });
    const loaded = await crm.get(locationId, id);
    if (!loaded) throw new Error('Missing synthetic fixture');
    customer = loaded;
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('resolves selection on the hub, records one immutable event and replays without a second revision', async () => {
    const order = await draft(),
      selection = { customerId: customer.id, customerVersion: customer.version };
    const first = await select(order, selection, 'attach-replay');
    expect(first.statusCode).toBe(200);
    const attached = first.json<OrderSnapshot>();
    expect(attached.customer).toMatchObject({
      customerId: customer.id,
      customerVersion: 1,
      name: 'Synthetic customer',
      phone: { number: '+18315550100' },
      address: { line1: '100 Test Street' },
      flags: ['VIP'],
    });
    expect(JSON.stringify(attached.customer)).not.toContain('Private CRM note');
    expect(QuoteOkSchema.parse(attached.quote).totalCents).toBe(
      QuoteOkSchema.parse(order.quote).totalCents,
    );
    expect((await select(order, selection, 'attach-replay')).json()).toEqual(attached);
    const events = await db
      .selectFrom('order_events')
      .select('payload as event')
      .where('order_id', '=', order.id)
      .orderBy('seq')
      .execute();
    expect(events).toHaveLength(2);
    expect(events[1]?.event).toMatchObject({
      type: 'CustomerAssigned',
      customer: attached.customer,
    });
    expect(
      replayOrder(events.map((row) => row.event) as Parameters<typeof replayOrder>[0]).customer,
    ).toEqual(attached.customer);
    expect(
      (
        await db
          .selectFrom('orders')
          .select('customer_id')
          .where('id', '=', order.id)
          .executeTakeFirstOrThrow()
      ).customer_id,
    ).toBe(customer.id);
    const notices = await db
      .selectFrom('outbox_events')
      .select('payload')
      .where('topic', '=', `orders.${locationId}`)
      .execute();
    expect(JSON.stringify(notices)).not.toContain('Test Street');
    expect(JSON.stringify(notices)).not.toContain('+18315550100');
  });
  it('keeps the chosen snapshot after profile edits and rejects stale profile selections', async () => {
    const order = await draft();
    const attached = (
      await select(order, { customerId: customer.id, customerVersion: 1 })
    ).json<OrderSnapshot>();
    await crm.save({
      id: customer.id,
      locationId,
      expectedVersion: 1,
      key: 'fixture-edit',
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        ...customer.details,
        name: 'Changed profile',
        addresses: customer.details.addresses.map((a) => ({ ...a, line1: '200 Changed Street' })),
      },
    });
    const loaded = (
      await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      })
    ).json<OrderSnapshot>();
    expect(loaded.customer).toEqual(attached.customer);
    expect(
      (await select(await draft(), { customerId: customer.id, customerVersion: 1 })).statusCode,
    ).toBe(409);
    const current = await crm.get(locationId, customer.id);
    if (!current) throw new Error('Missing profile');
    customer = current;
  });
  it('rejects foreign customers/contacts and client-forged resolved events', async () => {
    const foreign = systemIdGen.next();
    await db
      .insertInto('customers')
      .values({ id: foreign, location_id: otherLocation, name: 'Foreign' })
      .execute();
    const order = await draft();
    expect((await select(order, { customerId: foreign, customerVersion: 1 })).statusCode).toBe(404);
    expect(
      (
        await select(order, {
          customerId: customer.id,
          customerVersion: customer.version,
          addressId: systemIdGen.next(),
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await select(order, {
          customerId: customer.id,
          customerVersion: customer.version,
          phoneId: systemIdGen.next(),
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await post(`/v1/orders/${order.id}/revise`, {
          expectedRevision: 1,
          events: [{ type: 'CustomerAssigned', customer: null }],
        })
      ).statusCode,
    ).toBe(400);
  });
  it('detaches through an event and preserves earlier revision history', async () => {
    const order = await draft();
    const attached = (
      await select(order, { customerId: customer.id, customerVersion: customer.version })
    ).json<OrderSnapshot>();
    const response = await select(attached, null);
    expect(response.statusCode).toBe(200);
    expect(response.json<OrderSnapshot>().customer).toBeNull();
    expect(
      (
        await db
          .selectFrom('orders')
          .select('customer_id')
          .where('id', '=', order.id)
          .executeTakeFirstOrThrow()
      ).customer_id,
    ).toBeNull();
    expect(
      (
        await db
          .selectFrom('order_events')
          .select('payload as event')
          .where('order_id', '=', order.id)
          .orderBy('seq')
          .execute()
      )[1]?.event,
    ).toMatchObject({ type: 'CustomerAssigned', customer: { customerId: customer.id } });
  });
  it('hides orders from another location, including customer snapshots and mutation routes', async () => {
    const order = await draft();
    const attached = (
      await select(order, { customerId: customer.id, customerVersion: customer.version })
    ).json<OrderSnapshot>();
    const foreignApp = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'order_customers_other' }),
      db,
      outbox: { enabled: false },
    });
    await foreignApp.ready();
    try {
      const foreignStaff = await seedStaff(db, foreignApp, otherLocation);
      const get = await foreignApp.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: foreignStaff.owner.headers,
      });
      expect(get.statusCode).toBe(404);
      expect(get.body).not.toContain('Changed profile');
      for (const [suffix, extra] of [
        ['revise', { events: [{ type: 'CustomerSelected', selection: null }] }],
        ['submit', {}],
        ['cancel', { reason: 'Foreign location' }],
        ['fulfillment', { action: 'FIRE' }],
      ] as const) {
        const response = await foreignApp.inject({
          method: 'POST',
          url: `/v1/orders/${order.id}/${suffix}`,
          headers: { ...foreignStaff.owner.headers, 'idempotency-key': `foreign-${suffix}` },
          payload: { expectedRevision: attached.revision, ...extra },
        });
        expect(response.statusCode).toBe(404);
      }
      const local = await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      });
      expect(local.json()).toEqual(attached);
    } finally {
      await foreignApp.close();
    }
  });
  it('redacts customer data from order reads and lifecycle replies for kitchen-only staff, including cached replies', async () => {
    let order = await draft();
    order = (
      await select(order, { customerId: customer.id, customerVersion: customer.version })
    ).json<OrderSnapshot>();
    order = (
      await post(`/v1/orders/${order.id}/submit`, { expectedRevision: order.revision })
    ).json<OrderSnapshot>();
    order = (
      await post(`/v1/orders/${order.id}/fulfillment`, {
        expectedRevision: order.revision,
        action: 'FIRE',
      })
    ).json<OrderSnapshot>();
    const body = { expectedRevision: order.revision, action: 'READY' };
    const ready = await post(
      `/v1/orders/${order.id}/fulfillment`,
      body,
      'private-replay',
      staff.owner.headers,
    );
    expect(ready.statusCode).toBe(200);
    expect(ready.json<OrderSnapshot>().customer).toBeDefined();
    // A second order in the kitchen, for a step a cook may still take (Ready). Since Q-83
    // (owner, 2026-11-22) "Picked up" needs the right to edit orders, which a cook lacks.
    let other = await draft();
    other = (
      await select(other, { customerId: customer.id, customerVersion: customer.version })
    ).json<OrderSnapshot>();
    other = (
      await post(`/v1/orders/${other.id}/submit`, { expectedRevision: other.revision })
    ).json<OrderSnapshot>();
    other = (
      await post(`/v1/orders/${other.id}/fulfillment`, {
        expectedRevision: other.revision,
        action: 'FIRE',
      })
    ).json<OrderSnapshot>();
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.owner.employeeId)
      .execute();
    const get = await app.inject({
      method: 'GET',
      url: `/v1/orders/${order.id}`,
      headers: staff.owner.headers,
    });
    expect(get.statusCode).toBe(200);
    expect(get.json<OrderSnapshot>().customer).toBeUndefined();
    const replay = await post(
      `/v1/orders/${order.id}/fulfillment`,
      body,
      'private-replay',
      staff.owner.headers,
    );
    expect(replay.statusCode).toBe(409);
    expect(replay.body).not.toContain('Test Street');
    const recalled = await post(
      `/v1/orders/${other.id}/fulfillment`,
      { expectedRevision: other.revision, action: 'READY' },
      'cook-reply',
      staff.owner.headers,
    );
    expect(recalled.statusCode).toBe(200);
    expect(recalled.json<OrderSnapshot>().customer).toBeUndefined();
    await db
      .updateTable('employees')
      .set({ role_id: 'OWNER' })
      .where('id', '=', staff.owner.employeeId)
      .execute();
  });

  // Q-94 (owner, 2026-11-23): with the hub away a cashier types a name and a phone and
  // carries on; the terminal sends them with the order when the hub is back. The hub then
  // finds the customer on file or makes one, and attaches it, in the order's own write.
  describe('a customer typed while the hub was away (Q-94)', () => {
    const typed = (
      order: OrderSnapshot,
      name: string,
      phone: string,
      key?: string,
      headers?: Record<string, string>,
    ) =>
      post(
        `/v1/orders/${order.id}/revise`,
        { expectedRevision: order.revision, events: [{ type: 'CustomerTyped', name, phone }] },
        key,
        headers,
      );
    const onFile = (phone: string) => crm.phoneMatches(locationId, phone, 5);
    // This block's own customer on file: the tests above change theirs.
    let filed: Customer;
    beforeAll(async () => {
      const id = systemIdGen.next();
      await crm.save({
        id,
        locationId,
        expectedVersion: 0,
        key: 'fixture-typed',
        actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
        details: {
          name: 'Morgan Onfile',
          notes: '',
          flags: [],
          phones: [
            { id: systemIdGen.next(), label: 'Home', number: '+18315550198', primary: true },
            { id: systemIdGen.next(), label: 'Cell', number: '+18315550199', primary: false },
          ],
          addresses: [
            {
              id: systemIdGen.next(),
              label: 'Home',
              line1: '9 Example Court',
              line2: '',
              city: 'Testville',
              region: 'CA',
              postalCode: '95000',
              country: 'US',
              instructions: '',
              primary: true,
            },
          ],
        },
      });
      const loaded = await crm.get(locationId, id);
      if (!loaded) throw new Error('Missing typed-customer fixture');
      filed = loaded;
    });

    it('a phone on nobody`s file makes a new customer and attaches it, with its phone', async () => {
      const order = await draft();
      const res = await typed(order, '  Riley Example ', '(831) 555-0177');
      expect(res.statusCode, res.body).toBe(200);
      const after = res.json<OrderSnapshot>();
      expect(after.customer).toMatchObject({
        customerVersion: 1,
        name: 'Riley Example',
        phone: { number: '+18315550177', primary: true },
        flags: [],
      });
      expect(after.customer?.address).toBeUndefined();
      const made = await onFile('+18315550177');
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({
        customerId: after.customer?.customerId,
        name: 'Riley Example',
      });
      // What is stored is the hub's own resolved event, never the typed one.
      const events = await db
        .selectFrom('order_events')
        .select('type')
        .where('order_id', '=', order.id)
        .execute();
      expect(events.map((e) => e.type)).toContain('CustomerAssigned');
      expect(events.map((e) => e.type)).not.toContain('CustomerTyped');
      // The new file is on record as saved by the cashier whose order it was.
      const saved = await db
        .selectFrom('audit_logs')
        .select(['actor_employee_id', 'target_id'])
        .where('action', '=', 'CUSTOMER_SAVE')
        .where('target_id', '=', after.customer?.customerId ?? '')
        .execute();
      expect(saved).toEqual([
        { actor_employee_id: staff.cashier.employeeId, target_id: after.customer?.customerId },
      ]);
    });

    it('the phone of one customer and a name that fits attaches that customer: nobody new', async () => {
      const order = await draft();
      const res = await typed(order, 'morgan', '831-555-0199');
      expect(res.statusCode, res.body).toBe(200);
      // The order gets the phone that was typed, not the file's first one.
      expect(res.json<OrderSnapshot>().customer).toMatchObject({
        customerId: filed.id,
        name: 'Morgan Onfile',
        phone: { number: '+18315550199', label: 'Cell' },
      });
      expect(await onFile('+18315550199')).toHaveLength(1);
    });

    it('the same phone under another name is another person: a new file, the first untouched', async () => {
      const order = await draft();
      const res = await typed(order, 'Jordan Other', '+18315550199');
      expect(res.statusCode, res.body).toBe(200);
      const attached = res.json<OrderSnapshot>().customer;
      expect(attached?.customerId).not.toBe(filed.id);
      expect(attached).toMatchObject({ name: 'Jordan Other', phone: { number: '+18315550199' } });
      expect((await onFile('+18315550199')).map((m) => m.name).sort()).toEqual([
        'Jordan Other',
        'Morgan Onfile',
      ]);
      expect((await crm.get(locationId, filed.id))?.version).toBe(filed.version);
      // Two people now share the phone: each is still found by their own name.
      const again = await typed(await draft(), 'Morgan', '+18315550199');
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json<OrderSnapshot>().customer?.customerId).toBe(filed.id);
      const other = await typed(await draft(), 'jordan', '+18315550199');
      expect(other.json<OrderSnapshot>().customer?.customerId).toBe(attached?.customerId);
      expect(await onFile('+18315550199')).toHaveLength(2);
    });

    it('said twice under one key it is one revision; said again for another order it finds the file it made', async () => {
      const order = await draft();
      const first = await typed(order, 'Casey Twice', '8315550155', 'typed-replay');
      expect(first.statusCode, first.body).toBe(200);
      expect((await typed(order, 'Casey Twice', '8315550155', 'typed-replay')).json()).toEqual(
        first.json(),
      );
      const other = await draft();
      const again = await typed(other, 'Casey Twice', '(831) 555-0155');
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json<OrderSnapshot>().customer?.customerId).toBe(
        first.json<OrderSnapshot>().customer?.customerId,
      );
      expect(await onFile('+18315550155')).toHaveLength(1);
    });

    it('a phone that is not a phone is refused and nobody is made', async () => {
      const order = await draft();
      const before = (await db.selectFrom('customers').select('id').execute()).length;
      const res = await typed(order, 'No Phone', '555-01');
      expect(res.statusCode).toBe(422);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('CUSTOMER_PHONE_INVALID');
      expect((await db.selectFrom('customers').select('id').execute()).length).toBe(before);
      expect(
        (
          await post(`/v1/orders/${order.id}/revise`, {
            expectedRevision: order.revision,
            events: [{ type: 'CustomerTyped', name: '', phone: '8315550100' }],
          })
        ).statusCode,
      ).toBe(400);
    });

    it('needs the right to save customers: staff without it are refused and nobody is made', async () => {
      const order = await draft();
      const role = await db
        .selectFrom('roles')
        .select('permissions')
        .where('id', '=', 'CASHIER')
        .executeTakeFirstOrThrow();
      await db
        .updateTable('roles')
        .set({
          permissions: JSON.stringify(role.permissions.filter((p) => p !== 'CUSTOMER_EDIT')),
        })
        .where('id', '=', 'CASHIER')
        .execute();
      try {
        const res = await typed(order, 'Not Allowed', '8315550166');
        expect(res.statusCode).toBe(403);
        expect(await onFile('+18315550166')).toEqual([]);
      } finally {
        await db
          .updateTable('roles')
          .set({ permissions: JSON.stringify(role.permissions) })
          .where('id', '=', 'CASHIER')
          .execute();
      }
    });
  });
});
