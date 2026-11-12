import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  CASSIDYS_ADD_ON,
  CASSIDYS_CHEESE,
  CASSIDYS_SPECIALTY,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T06 (Q-13): the ProfitPlus sales export. Real orders through the API on Cassidy's
 * menu: a discounted pair of Combinations, a ½ Combination / ½ Hawaiian with bacon swapped
 * for the Hawaiian's ham, a Large Pan Cheese with pepperoni, plus a draft, a cancelled order
 * and an order the day before. Every number is worked out by hand from the price list.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('ProfitPlus sales export (M9-T06)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Sunday 6:30 PM in Watsonville: business date 2026-11-08.
  const clock = fakeClock('2026-11-09T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `pp-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function order(
    lines: object[],
    opts: { submit?: boolean; discountCents?: number } = {},
  ): Promise<OrderSnapshot> {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (opts.discountCents !== undefined) {
      const d = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'AMOUNT', cents: opts.discountCents, reason: 'regular' },
            },
          },
        ],
      });
      expect(d.statusCode).toBe(200);
      o = d.json<OrderSnapshot>();
    }
    if (opts.submit === false) return o;
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode).toBe(200);
    return s.json<OrderSnapshot>();
  }

  const combos = { itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] };
  const split = {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
    sections: {
      style: 'HALVES',
      parts: [
        { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
        {
          portion: 'RIGHT',
          itemId: 'pizza_hawaiian',
          modifiers: [{ modifierId: 'bacon', action: 'SUBSTITUTE', replacesModifierId: 'ham' }],
        },
      ],
    },
  };
  const panPepperoni = {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [{ modifierId: 'crust_pan' }, { modifierId: 'pepperoni' }],
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_profitplus'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'profitplus_api',
        name: 'ProfitPlus API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'profitplus_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Sunday 2026-11-08: one Large Pan Cheese with pepperoni.
    await order([panPepperoni]);

    // Monday 2026-11-09: two Combinations ($3 off), the split pizza, the pan pizza; a
    // draft and a cancelled order that never count.
    clock.set('2026-11-10T02:30:00Z');
    staff = await refreshLogins(app, staff);
    await order([combos], { discountCents: 300 });
    await order([split]);
    await order([panPepperoni]);
    await order([combos], { submit: false });
    const cancelled = await order([split]);
    const c = await post(`/v1/orders/${cancelled.id}/cancel`, {
      expectedRevision: cancelled.revision,
      reason: 'customer left',
    });
    expect(c.statusCode).toBe(200);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const csv = async (from: string, to: string) => {
    const res = await get(`/v1/reports/profitplus.csv?from=${from}&to=${to}`);
    expect(res.statusCode).toBe(200);
    return res;
  };

  const combination = CASSIDYS_SPECIALTY.large; // 34.29
  // The split pizza costs its dearer section (ADR-0011): the Combination half, 34.29, and
  // bacon for ham is a free swap. Shared: 17.15 to the first section, 17.14 to the second.
  const pan = CASSIDYS_CHEESE.large + CASSIDYS_ADD_ON.large + CASSIDYS_ADD_ON.large;
  const dollars = (cents: number) => (cents / 100).toFixed(2);

  it('lists items as their sections, and every topping and choice by size and action', async () => {
    const res = await csv('2026-11-09', '2026-11-09');
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="profitplus-sales-2026-11-09-to-2026-11-09.csv"',
    );
    expect(res.body.trim().split('\r\n')).toEqual([
      'Date,Sold or waste,Type,Code,Name,Size code,Size,Action,Quantity,Net sales',
      `2026-11-09,Sold,Item,pizza_cheese,Cheese Pizza,large,Large,,1,${dollars(pan)}`,
      // 2 from the discounted order (68.58 − 3.00) and half of the split pizza (17.15).
      `2026-11-09,Sold,Item,pizza_combination,Combination,large,Large,,2.5,${dollars(2 * combination - 300 + 1715)}`,
      '2026-11-09,Sold,Item,pizza_hawaiian,Hawaiian,large,Large,,0.5,17.14',
      '2026-11-09,Sold,Modifier,bacon,Bacon,large,Large,Substitute,0.5,',
      '2026-11-09,Sold,Modifier,ham,Ham,large,Large,Replaced,0.5,',
      '2026-11-09,Sold,Modifier,crust_pan,Pan crust,large,Large,Add,1,',
      '2026-11-09,Sold,Modifier,pepperoni,Pepperoni,large,Large,Add,1,',
      // Two Combinations and the split pizza on the regular crust (not the pan pizza).
      '2026-11-09,Sold,Modifier,crust_regular,Regular crust,large,Large,Default,3,',
    ]);
  });

  it('adds up to the net sales of the sales report, day by day', async () => {
    const res = await csv('2026-11-08', '2026-11-09');
    const rows = res.body.trim().split('\r\n').slice(1);
    expect(rows[0]).toBe(
      `2026-11-08,Sold,Item,pizza_cheese,Cheese Pizza,large,Large,,1,${dollars(pan)}`,
    );
    const items = rows.filter((r) => r.split(',')[2] === 'Item');
    const net = items.reduce((s, r) => s + Math.round(Number(r.split(',')[9]) * 100), 0);
    const sales = await get('/v1/reports/sales?from=2026-11-08&to=2026-11-09');
    expect(net).toBe(sales.json<{ totals: { netCents: number } }>().totals.netCents);
  });

  it('is for managers, with the same range rules as the sales reports', async () => {
    expect(
      (await get('/v1/reports/profitplus.csv?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/profitplus.csv?from=2026-11-10&to=2026-11-09')).statusCode).toBe(
      400,
    );
    expect((await get('/v1/reports/profitplus.csv?from=2025-01-01&to=2026-11-09')).statusCode).toBe(
      400,
    );
  });

  // Risk R-06 (playbook IV-04): a pizza made and then cancelled used up food. It shows as
  // Waste with no sales; an order cancelled before the kitchen got it does not show at all.
  it('lists food made and then cancelled as waste, with no sales', async () => {
    clock.set('2026-11-11T02:30:00Z'); // Tuesday 6:30 PM: 2026-11-10
    staff = await refreshLogins(app, staff);
    const made = await order([panPepperoni]);
    const fired = await post(`/v1/orders/${made.id}/fulfillment`, {
      expectedRevision: made.revision,
      action: 'FIRE',
    });
    expect(fired.statusCode, fired.body).toBe(200);
    const cancel = await post(`/v1/orders/${made.id}/cancel`, {
      expectedRevision: fired.json<OrderSnapshot>().revision,
      reason: 'customer left',
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    // Cancelled before the kitchen: no rows.
    const unmade = await order([combos]);
    expect(
      (
        await post(`/v1/orders/${unmade.id}/cancel`, {
          expectedRevision: unmade.revision,
          reason: 'wrong order',
        })
      ).statusCode,
    ).toBe(200);

    const rows = (await csv('2026-11-10', '2026-11-10')).body.trim().split('\r\n').slice(1);
    expect(rows).toEqual([
      '2026-11-10,Waste,Item,pizza_cheese,Cheese Pizza,large,Large,,1,0.00',
      '2026-11-10,Waste,Modifier,crust_pan,Pan crust,large,Large,Add,1,',
      '2026-11-10,Waste,Modifier,pepperoni,Pepperoni,large,Large,Add,1,',
    ]);
  });
});
