import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { KitchenQueue, OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { cassidysMenuInput, ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Owner 2026-11-22 (Q-78): salads, sides and drinks are added up front. An order of only
 * those has nothing for the kitchen: once sent it is ready for the counter, never waiting on
 * a kitchen bump that cannot come, and it goes all the way to Completed.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: front-only order tests skipped');
describe.skipIf(!base)('an order with nothing for the kitchen', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    kitchen = systemIdGen.next();
  const post = async (url: string, payload: object, status = 200) => {
    const res = await app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
    });
    expect(res.statusCode, res.body).toBe(status);
    return res.json<OrderSnapshot>();
  };
  const get = async <T>(url: string): Promise<T> =>
    (await app.inject({ method: 'GET', url, headers: staff.owner.headers })).json<T>();
  const step = (s: OrderSnapshot, action: string) =>
    post(`/v1/orders/${s.id}/fulfillment`, { expectedRevision: s.revision, action });
  const SALADS = {
    lineId: 'salads',
    itemId: 'salad',
    variantId: 'regular',
    quantity: 2,
    modifiers: [{ modifierId: 'ranch_dressing' }],
  };
  const SODA = {
    lineId: 'soda',
    itemId: 'soda_2l',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'coke' }],
  };
  const WINGS = {
    lineId: 'wings',
    itemId: 'wings_5',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  async function send(lines: object[]): Promise<OrderSnapshot> {
    const created = await post(
      '/v1/orders',
      {
        channel: 'COUNTER',
        customer: await defaultCustomer(db, loc, staff),
        fulfillment: { type: 'PICKUP' },
        cart: { lines, couponCodes: [] },
      },
      201,
    );
    const submitted = await post(`/v1/orders/${created.id}/submit`, { expectedRevision: 1 });
    return step(submitted, 'FIRE');
  }
  const tickets = (orderId: string) =>
    db.selectFrom('production_tickets').select('id').where('order_id', '=', orderId).execute();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_kitchen_front'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'kitchen_front_api',
        name: 'Kitchen front test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, cassidysMenuInput(loc), { updatedBy: null });
    await menus.publish(loc);
    // The likely first install: one kitchen taking ALL (all kitchen food).
    await db
      .insertInto('kitchen_stations')
      .values({
        id: kitchen,
        location_id: loc,
        name: 'Kitchen',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: kitchen,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'kitchen_front_api' }),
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

  it('two salads and a soda: ready as soon as sent, no kitchen ticket, through to Completed', async () => {
    const sent = await send([SALADS, SODA]);
    expect(sent.fulfillmentStatus).toBe('READY');
    expect(await tickets(sent.id)).toEqual([]);
    expect(
      (await get<KitchenQueue>(`/v1/kitchen/tickets?station=${kitchen}`)).tickets.some(
        (t) => t.orderId === sent.id,
      ),
    ).toBe(false);
    // The send and the ready are one write.
    const events = await db
      .selectFrom('order_events')
      .select(['revision', 'type'])
      .where('order_id', '=', sent.id)
      .where('type', 'in', ['OrderFired', 'OrderReady'])
      .execute();
    expect(events.map((e) => [e.revision, e.type])).toEqual([
      [sent.revision, 'OrderFired'],
      [sent.revision, 'OrderReady'],
    ]);
    // The board shows what to add at the counter.
    const row = (await get<{ orders: OrderSummary[] }>('/v1/orders')).orders.find(
      (o) => o.id === sent.id,
    );
    expect(row?.counterItems).toEqual([
      { quantity: 2, name: 'Salad', details: ['Ranch'] },
      { quantity: 1, name: '2 Liter Soda', details: ['Coke'] },
    ]);
    expect(sent.quote.ok).toBe(true);
    const total = sent.quote.ok ? sent.quote.totalCents : 0;
    await post(
      '/v1/tenders',
      {
        orderId: sent.id,
        expectedRevision: sent.revision,
        tender: 'CREDIT',
        amountCents: total,
        dueCents: total,
      },
      201,
    );
    const paid = await get<OrderSnapshot>(`/v1/orders/${sent.id}`);
    const picked = await step(paid, 'PICKED_UP');
    const done = await step(picked, 'COMPLETED');
    expect(done).toMatchObject({ fulfillmentStatus: 'COMPLETED', paymentStatus: 'PAID' });
    const after = (await get<{ orders: OrderSummary[] }>('/v1/orders')).orders.find(
      (o) => o.id === sent.id,
    );
    expect(after?.counterItems).toBeUndefined();
  });

  it('kitchen food added to an order that was sent with none reaches the kitchen', async () => {
    // Found by the Friday-rush load test on 2026-11-23: two sodas were sent (nothing to
    // make, so Ready and no ticket), garlic bread was added afterwards, and the kitchen
    // never heard of it. "No ticket yet" had meant "not sent yet" until Q-78.
    const sent = await send([SODA]);
    expect(sent.fulfillmentStatus).toBe('READY');
    expect(await tickets(sent.id)).toHaveLength(0);
    // One more drink: still nothing for the kitchen, still no ticket.
    const drink = await post(`/v1/orders/${sent.id}/revise`, {
      expectedRevision: sent.revision,
      events: [{ type: 'LineAdded', line: { ...SODA, lineId: 'soda2' } }],
    });
    expect(await tickets(sent.id)).toHaveLength(0);
    // Wings: the kitchen's first sight of this order, with the wings and nothing else.
    const food = await post(`/v1/orders/${sent.id}/revise`, {
      expectedRevision: drink.revision,
      events: [{ type: 'LineAdded', line: WINGS }],
    });
    expect(await tickets(sent.id)).toHaveLength(1);
    const queue = await get<KitchenQueue>(`/v1/kitchen/tickets?station=${kitchen}`);
    const ticket = queue.tickets.find((t) => t.orderId === sent.id);
    expect(ticket).toMatchObject({ kind: 'ORIGINAL', status: 'QUEUED', revision: food.revision });
    expect(ticket?.order.lines.map((l) => l.lineId)).toEqual(['wings']);
    expect(JSON.stringify(ticket)).not.toMatch(/Soda|Coke/);
    // A later change to that food is a change to the same ticket's order, not a second new one.
    const more = await post(`/v1/orders/${sent.id}/revise`, {
      expectedRevision: food.revision,
      events: [{ type: 'LineAdded', line: { ...WINGS, lineId: 'wings2' } }],
    });
    const after = await get<KitchenQueue>(`/v1/kitchen/tickets?station=${kitchen}`);
    const latest = after.tickets.find((t) => t.orderId === sent.id && t.revision === more.revision);
    expect(latest?.kind).toBe('MODIFIED');
    expect(latest?.order.lines.map((l) => l.lineId).sort()).toEqual(['wings', 'wings2']);
  });

  it('an order with kitchen food still waits for the kitchen', async () => {
    const sent = await send([WINGS, SALADS]);
    expect(sent.fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(await tickets(sent.id)).toHaveLength(1);
    const queue = await get<KitchenQueue>(`/v1/kitchen/tickets?station=${kitchen}`);
    const ticket = queue.tickets.find((t) => t.orderId === sent.id);
    expect(JSON.stringify(ticket)).not.toMatch(/Salad|Ranch/);
  });
});
