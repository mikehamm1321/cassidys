import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Audit 2026-11-19 (A2-01 and A1-01; playbook PZ-13 and invariant 3): an order the shop has
 * taken keeps its prices. Every later change used to price the whole order again at the time
 * of the change, so a timed price ended for food already sold, and after closing time the
 * change was refused outright. A web or phone-agent order waiting for a person was judged
 * at the moment of the tap, so one placed just before the last-order time was refused.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('an order the shop has taken keeps its prices', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 16 November 2026, 3:55 PM in the shop (PST, UTC-8).
  const clock = fakeClock('2026-11-16T23:55:00Z');
  const location = systemIdGen.next();
  const post = (url: string, payload: object, who = () => staff.manager.headers) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...who(), 'idempotency-key': systemIdGen.next() },
      payload,
    });
  const at = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
  };
  const pizza: CartLine = {
    lineId: 'pz',
    itemId: 'pizza_cheese',
    variantId: 'personal',
    quantity: 1,
    modifiers: [],
  };
  const bread: CartLine = {
    lineId: 'gb',
    itemId: 'garlic_bread',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  const unit = (order: OrderSnapshot, lineId: string): number => {
    if (!order.quote.ok) throw new Error('order has no price');
    const line = order.quote.lines.find((l) => l.lineId === lineId);
    if (!line) throw new Error(`no line ${lineId}`);
    return line.unitCents;
  };
  const total = (order: OrderSnapshot): number => {
    if (!order.quote.ok) throw new Error('order has no price');
    return order.quote.totalCents;
  };
  async function sent(
    channel: 'COUNTER' | 'WEB' = 'COUNTER',
    lines: CartLine[] = [pizza],
  ): Promise<OrderSnapshot> {
    const created = await post('/v1/orders', {
      channel,
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OrderSnapshot>();
    const submit = await post(`/v1/orders/${draft.id}/submit`, {
      expectedRevision: draft.revision,
    });
    expect(submit.statusCode, submit.body).toBe(200);
    return submit.json<OrderSnapshot>();
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_accepted_prices'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'accepted_prices',
        name: 'Accepted prices',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ orderRules: { requireCustomer: false } }),
      })
      .execute();
    const menu = cassidysMenuInput(location);
    // A weekday lunch price, a Monday that closes at 4 PM, and a Tuesday whose online
    // orders stop at 9:50 PM while the shop itself stays open until 11 PM.
    menu.priceRules = [
      {
        id: 'lunch_price',
        name: 'Lunch price',
        days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
        startTime: '11:00',
        endTime: '16:00',
        overrides: [{ itemId: 'pizza_cheese', variantId: 'personal', priceCents: 500 }],
      },
    ];
    menu.hours = {
      MON: [{ open: '11:00', close: '16:00' }],
      TUE: [{ open: '11:00', close: '23:00' }],
    };
    menu.lastOrder = { TUE: { allOrders: '21:50' } };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'accepted_prices' }),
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

  it('a note added after the lunch price ended, and after closing, leaves the sold pizza at its price', async () => {
    await at('2026-11-16T23:55:00Z'); // Monday 3:55 PM
    const order = await sent();
    expect(unit(order, 'pz')).toBe(500);
    await at('2026-11-17T00:30:00Z'); // Monday 4:30 PM: lunch price over, shop closed
    const noted = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'extra napkins' } }],
    });
    expect(noted.statusCode, noted.body).toBe(200);
    const after = noted.json<OrderSnapshot>();
    expect(unit(after, 'pz')).toBe(500);
    expect(total(after)).toBe(total(order));
  });

  it('food added to a sent order after the window is priced as part of the same sale', async () => {
    await at('2026-11-16T23:55:00Z');
    const order = await sent();
    await at('2026-11-17T00:30:00Z');
    const added = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'LineAdded', line: bread }],
    });
    expect(added.statusCode, added.body).toBe(200);
    const after = added.json<OrderSnapshot>();
    expect(unit(after, 'pz')).toBe(500);
    expect(total(after)).toBeGreaterThan(total(order));
  });

  it('a new website order after closing is still refused, the counter is not, and one after the lunch window pays the full price', async () => {
    await at('2026-11-17T00:30:00Z'); // Monday 4:30 PM, closed
    // The hours still count for a new order (the audit's fix is for orders already taken).
    // Since Q-27 (owner, 2026-11-23) they refuse the website and the phone agent only: the
    // counter is never blocked (Q-95), so the same order keyed in by a cashier is taken.
    const closed = await post('/v1/orders', {
      channel: 'WEB',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [pizza], couponCodes: [] },
    });
    expect(closed.statusCode, closed.body).toBe(422);
    expect(closed.body).toContain('STORE_CLOSED');
    const counter = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [pizza], couponCodes: [] },
    });
    expect(counter.statusCode, counter.body).toBe(201);
    expect(counter.json<OrderSnapshot>().quote.ok).toBe(true);
    await at('2026-11-18T01:00:00Z'); // Tuesday 5:00 PM, open, lunch price over
    const full = await sent();
    expect(unit(full, 'pz')).toBeGreaterThan(500);
  });

  it('a web order placed before the last-order time is sent by staff after it', async () => {
    await at('2026-11-18T05:49:00Z'); // Tuesday 9:49 PM
    const created = await post('/v1/orders', {
      channel: 'WEB',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [bread], couponCodes: [] },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OrderSnapshot>();
    await at('2026-11-18T05:52:00Z'); // 9:52 PM: the person at the counter taps Send
    const submit = await post(`/v1/orders/${draft.id}/submit`, {
      expectedRevision: draft.revision,
    });
    expect(submit.statusCode, submit.body).toBe(200);
    expect(total(submit.json<OrderSnapshot>())).toBe(total(draft));
    // Review of 2026-11-19: and it can still be changed after that (a note at 9:55). The
    // tap at 9:52 is not the sale's time either: that is after the last-order time too.
    const sentOrder = submit.json<OrderSnapshot>();
    await at('2026-11-18T05:55:00Z');
    const noted = await post(`/v1/orders/${sentOrder.id}/revise`, {
      expectedRevision: sentOrder.revision,
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'PICKUP', note: 'no onions' } }],
    });
    expect(noted.statusCode, noted.body).toBe(200);
    expect(total(noted.json<OrderSnapshot>())).toBe(total(draft));

    // A web order that arrives after the time is still refused.
    const late = await post('/v1/orders', {
      channel: 'WEB',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [bread], couponCodes: [] },
    });
    expect(late.statusCode, late.body).toBe(422);
  });
});
