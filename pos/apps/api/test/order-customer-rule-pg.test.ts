import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CustomerSelection, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Q-67 (owner's home test): a pickup or dine-in order typed in at the shop goes to the
 * kitchen only with a customer who has a phone number. The hub refuses it, not just the screen.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('the hub asks who a staff pickup or dine-in order is for', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next();
  let count = 0;
  const post = (url: string, payload: object, key = `rule-${++count}`) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.cashier.headers, 'idempotency-key': key },
    });
  const lines = [
    { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
  ];
  const draft = async (
    fulfillment: object,
    customer?: NonNullable<CustomerSelection>,
  ): Promise<OrderSnapshot> => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment,
      cart: { lines, couponCodes: [] },
      ...(customer ? { customer } : {}),
    });
    expect(created.statusCode).toBe(201);
    return created.json<OrderSnapshot>();
  };
  const submit = (order: OrderSnapshot) =>
    post(`/v1/orders/${order.id}/submit`, { expectedRevision: order.revision });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_customer_rule'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'customer_rule',
        name: 'Customer rule test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(loc);
    menu.hours = {};
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, menu, { updatedBy: null });
    await menus.publish(loc);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'customer_rule' }),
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

  it('refuses a pickup or dine-in order with no customer, and leaves it a draft', async () => {
    for (const fulfillment of [{ type: 'PICKUP' }, { type: 'DINE_IN', tableNumber: '4' }]) {
      const order = await draft(fulfillment);
      const refused = await submit(order);
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({ error: { code: 'ORDER_CUSTOMER_REQUIRED' } });
      const after = await app.inject({
        method: 'GET',
        url: `/v1/orders/${order.id}`,
        headers: staff.cashier.headers,
      });
      expect(after.json<OrderSnapshot>()).toMatchObject({
        fulfillmentStatus: 'DRAFT',
        revision: 1,
        displayNumber: null,
      });
    }
  });

  it('refuses a customer with no phone number', async () => {
    const order = await draft(
      { type: 'DINE_IN' },
      await seedCustomer(db, loc, staff, { phones: [] }),
    );
    const refused = await submit(order);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: { code: 'ORDER_CUSTOMER_PHONE_REQUIRED' } });
  });

  it('sends with a customer who has a phone, attached when the order is created', async () => {
    const order = await draft({ type: 'PICKUP' }, await seedCustomer(db, loc, staff));
    expect(order.customer).toMatchObject({
      name: 'Test customer',
      phone: { number: '+15595550142' },
    });
    const sent = await submit(order);
    expect(sent.statusCode).toBe(200);
    expect(sent.json<OrderSnapshot>().fulfillmentStatus).toBe('ACCEPTED');
  });

  it('sends when the file has phones although none was picked for the order', async () => {
    const order = await draft(
      { type: 'PICKUP' },
      await seedCustomer(db, loc, staff, { phones: ['+15595550143', '+15595550144'] }),
    );
    expect(order.customer?.phone).toBeUndefined();
    expect((await submit(order)).statusCode).toBe(200);
  });

  it('sends once the cashier attaches a customer to a refused order', async () => {
    const order = await draft({ type: 'PICKUP' });
    expect((await submit(order)).statusCode).toBe(422);
    const attached = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'CustomerSelected', selection: await seedCustomer(db, loc, staff) }],
    });
    expect(attached.statusCode).toBe(200);
    expect((await submit(attached.json<OrderSnapshot>())).statusCode).toBe(200);
  });

  it('still asks delivery for its address, not for the new rule', async () => {
    const order = await draft({ type: 'DELIVERY' });
    const refused = await submit(order);
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: { code: string } }>().error.code).not.toMatch(/^ORDER_CUSTOMER_/);
  });
});
