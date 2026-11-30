import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot, UsageActualsResponse, UsageReport } from '@cassidys/contracts';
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
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * ADR-0020 (Q-127): ingredient usage and variance beside ProfitPlus, through the API on
 * Cassidy's menu and the real pricing engine (so each line carries the kitchen modifiers the
 * ticket gets). Every figure is worked out by hand from the recipe rows below, in thousandths
 * of an ounce.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('ingredient usage and variance (ADR-0020)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Monday 6:30 PM in Watsonville: business date 2026-11-09.
  const clock = fakeClock('2026-11-10T02:30:00Z');
  const location = systemIdGen.next();
  let n = 0;
  const send = (
    method: 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    who: 'manager' | 'cashier' | 'owner' = 'manager',
    key: string | null = `usage-${String(++n)}`,
  ) =>
    app.inject({
      method,
      url,
      headers: { ...staff[who].headers, ...(key === null ? {} : { 'idempotency-key': key }) },
      ...(payload === undefined ? {} : { payload }),
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function order(lines: object[], opts: { submit?: boolean } = {}): Promise<OrderSnapshot> {
    const res = await send('POST', '/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode, res.body).toBe(201);
    const o = res.json<OrderSnapshot>();
    if (opts.submit === false) return o;
    const s = await send('POST', `/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode, s.body).toBe(200);
    return s.json<OrderSnapshot>();
  }
  const pizza = (itemId: string, modifiers: object[] = [], extra: object = {}) => ({
    itemId,
    variantId: 'large',
    quantity: 1,
    modifiers,
    ...extra,
  });
  const m = (modifierId: string, action = 'ADD', portion = 'WHOLE') => ({
    modifierId,
    action,
    portion,
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_report_usage'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'usage_api',
        name: 'Usage API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = cassidysMenuInput(location);
    // Open around the clock, so an order can be rung up at 1:30 AM.
    menu.hours = {};
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    const recipe = (recipeKey: string, sizeKey: string, list: [string, number][]) =>
      list.map(([ingredient_key, milli_ounces], position) => ({
        location_id: location,
        recipe_key: recipeKey,
        ingredient_key,
        size_key: sizeKey,
        position,
        milli_ounces,
      }));
    await db
      .insertInto('recipe_portions')
      .values([
        ...recipe('byo', 'large', [
          ['Dough', 20000],
          ['Pizza Sauce', 6000],
          ['Cheese', 8000],
          ['pepperoni', 4000],
          ['mushroom', 3000],
          ['bacon', 3000],
        ]),
        ...recipe('byo_pan', 'large', [['pepperoni', 4800]]),
        // No linguica row: a missing weight on each Combination.
        ...recipe('pizza_combination', 'large', [
          ['Dough', 20000],
          ['Pizza Sauce', 6000],
          ['Cheese', 8000],
          ['salami', 1000],
          ['pepperoni', 1500],
          ['mushroom', 2000],
          ['bell_pepper', 1000],
          ['white_onion', 1000],
          ['black_olives', 500],
          ['sausage', 2000],
        ]),
        ...recipe('pizza_hawaiian', 'large', [
          ['Dough', 20000],
          ['Pizza Sauce', 6000],
          ['Cheese', 8000],
          ['ham', 4000],
          ['pineapple', 3000],
        ]),
        ...recipe('sandwich_turkey', 'regular', [
          ['sw_add_turkey', 4000],
          ['sw_mayo', 1000],
          ['sw_mustard', 1000],
          ['sw_american', 1000],
          ['Bread', 1000],
          ['tomatoes', 1000],
          ['Iceberg Lettuce', 1150],
          ['Pickle', 1000],
          ['side_chips', 1000],
        ]),
      ])
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'usage_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());

    // Monday 2026-11-09.
    await order([pizza('pizza_combination')]);
    await order([
      pizza('pizza_cheese', [], {
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [] },
          ],
        },
      }),
    ]);
    await order([pizza('pizza_cheese', [m('crust_pan'), m('pepperoni')])]);
    await order([
      {
        itemId: 'sandwich_turkey',
        variantId: 'regular',
        quantity: 1,
        modifiers: [
          m('sw_american'),
          m('side_chips'),
          m('sw_add_turkey'),
          m('sw_lettuce', 'REMOVE'),
        ],
      },
    ]);
    await order([{ itemId: 'soda_2l', variantId: 'regular', quantity: 1, modifiers: [m('coke')] }]);
    await order([
      pizza('pizza_cheese', [
        m('pepperoni', 'ADD', 'LEFT'),
        m('mushroom', 'EXTRA'),
        m('bacon', 'LIGHT'),
      ]),
    ]);
    await order([pizza('pizza_combination', [m('mushroom', 'REMOVE')])]);
    // Never counted: a draft and a cancelled order.
    await order([pizza('pizza_combination')], { submit: false });
    const cancelled = await order([pizza('pizza_combination')]);
    const c = await send('POST', `/v1/orders/${cancelled.id}/cancel`, {
      expectedRevision: cancelled.revision,
      reason: 'customer left',
    });
    expect(c.statusCode, c.body).toBe(200);
    // Tuesday 1:30 AM is still Monday's business day (to 4 AM).
    clock.set('2026-11-10T09:30:00Z');
    staff = await refreshLogins(app, staff);
    await order([pizza('pizza_hawaiian')]);
    // Tuesday noon: Tuesday 2026-11-10.
    clock.set('2026-11-10T20:00:00Z');
    staff = await refreshLogins(app, staff);
    await order([pizza('pizza_combination')]);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const MONDAY = 'from=2026-11-09&to=2026-11-09';
  const report = async (query = MONDAY) => {
    const res = await get(`/v1/reports/usage?${query}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json<UsageReport>();
  };

  it('works out Monday’s ounces by the ticket’s rules, from the current weights', async () => {
    const r = await report();
    expect(r.usage.map((u) => [u.name, u.theoreticalMilliOunces])).toEqual([
      // Six pizzas: two Combinations, ½ Combination / ½ Hawaiian, the pan Cheese, the Cheese
      // with toppings, and the 1:30 AM Hawaiian. Each has 20 oz dough, 6 sauce, 8 cheese.
      ['Dough', 120000],
      ['Cheese', 48000],
      ['Pizza Sauce', 36000],
      // 1.5 + 0.75 (half) + 4.8 (pan) + 2 (half of 4) + 1.5.
      ['Pepperoni', 10550],
      // 2 + 1 (half) + 4.5 (extra: 3 × 1.5); none on the Combination without mushroom.
      ['Mushroom', 7500],
      // 2 (half of 4) + 4.
      ['Ham', 6000],
      // The sandwich's 4 oz and 1.5 oz extra meat.
      ['Turkey', 5500],
      ['Sausage', 5000],
      ['Pineapple', 4500],
      ['Bell Pepper', 2500],
      ['Salami', 2500],
      ['White Onion', 2500],
      // Light: 3 × 0.5.
      ['Bacon', 1500],
      ['Black Olives', 1250],
      ['American cheese', 1000],
      ['Bread', 1000],
      ['Chips', 1000],
      ['Mayo', 1000],
      ['Mustard', 1000],
      ['Pickle', 1000],
      ['Tomatoes', 1000],
    ]);
    expect(r.coverage.weighedQuantity).toBe(7);
    expect(r.coverage.noWeight).toEqual([
      {
        itemId: 'soda_2l',
        itemName: '2 Liter Soda',
        sizeKey: 'regular',
        sizeName: 'Regular',
        quantity: 1,
      },
    ]);
    expect(
      r.coverage.missingWeights.map((w) => [w.ingredientKey, w.itemId, w.sizeKey, w.quantity]),
    ).toEqual([
      ['linguica', 'pizza_combination', 'large', 2],
      ['linguica', 'pizza_cheese', 'large', 1],
    ]);
    expect(r.weights).toEqual({ basis: 'CURRENT', lastSavedAt: null });
    expect(r.variance).toBeNull();
  });

  it('Tuesday has only its own Combination, not the 1:30 AM order', async () => {
    const r = await report('from=2026-11-10&to=2026-11-10');
    expect(r.usage.find((u) => u.ingredientKey === 'Dough')?.theoreticalMilliOunces).toBe(20000);
    expect(r.usage.find((u) => u.ingredientKey === 'ham')).toBeUndefined();
  });

  const rows = [
    {
      ingredientKey: 'pepperoni',
      ingredientName: 'PEPPERONI',
      actualMilliOunces: 11550,
      costCentsPerLb: 400,
    },
    {
      ingredientKey: 'Cheese',
      ingredientName: 'Mozzarella',
      actualMilliOunces: 47000,
      costCentsPerLb: 8,
    },
    {
      ingredientKey: 'sw_add_turkey',
      ingredientName: 'Turkey',
      actualMilliOunces: 6000,
      costCentsPerLb: null,
    },
  ];

  it('is for managers: a cashier can neither read it nor bring usage in', async () => {
    expect((await get(`/v1/reports/usage?${MONDAY}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/usage/actuals?${MONDAY}`, 'cashier')).statusCode).toBe(403);
    expect((await get(`/v1/reports/usage/usage.csv?${MONDAY}`, 'cashier')).statusCode).toBe(403);
    const put = await send(
      'PUT',
      `/v1/reports/usage/actuals?${MONDAY}`,
      { source: 'CSV', rows },
      'cashier',
    );
    expect(put.statusCode).toBe(403);
    const del = await send('DELETE', `/v1/reports/usage/actuals?${MONDAY}`, undefined, 'cashier');
    expect(del.statusCode).toBe(403);
    expect((await get('/v1/reports/usage?from=2026-01-01&to=2027-01-02')).statusCode).toBe(400);
    expect((await get('/v1/reports/usage?from=2026-11-10&to=2026-11-09')).statusCode).toBe(400);
  });

  it('a save needs an Idempotency-Key, and refuses a row that is not a recipe ingredient', async () => {
    const noKey = await send(
      'PUT',
      `/v1/reports/usage/actuals?${MONDAY}`,
      { source: 'CSV', rows },
      'manager',
      null,
    );
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const unknown = await send('PUT', `/v1/reports/usage/actuals?${MONDAY}`, {
      source: 'CSV',
      rows: [
        {
          ingredientKey: 'napkins',
          ingredientName: 'Napkins',
          actualMilliOunces: 1,
          costCentsPerLb: null,
        },
      ],
    });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json<{ error: { code: string; path: string } }>().error).toMatchObject({
      code: 'USAGE_ACTUALS_INVALID',
      path: 'rows.0.ingredientKey',
    });
    const twice = await send('PUT', `/v1/reports/usage/actuals?${MONDAY}`, {
      source: 'CSV',
      rows: [rows[0], { ...rows[0], ingredientName: 'Pepperoni again' }],
    });
    expect(twice.statusCode).toBe(400);
    expect((await get(`/v1/reports/usage/variance.csv?${MONDAY}`)).statusCode).toBe(404);
  });

  it('stores ProfitPlus usage for the period and shows the variance, in ounces, percent and dollars', async () => {
    const put = await send(
      'PUT',
      `/v1/reports/usage/actuals?${MONDAY}`,
      { source: 'CSV', rows },
      'manager',
      'usage-save-1',
    );
    expect(put.statusCode, put.body).toBe(200);
    const saved = put.json<UsageActualsResponse>().actuals;
    expect(saved).toMatchObject({
      from: '2026-11-09',
      to: '2026-11-09',
      source: 'CSV',
      importedBy: { name: 'Manager' },
    });
    // The same request again (a retry) is answered the same and saved once.
    const retry = await send(
      'PUT',
      `/v1/reports/usage/actuals?${MONDAY}`,
      { source: 'CSV', rows },
      'manager',
      'usage-save-1',
    );
    expect(retry.json<UsageActualsResponse>().actuals?.batchId).toBe(saved?.batchId);
    const audits = await db
      .selectFrom('audit_logs')
      .select(['action'])
      .where('location_id', '=', location)
      .where('action', '=', 'USAGE_ACTUALS_SAVED')
      .execute();
    expect(audits).toHaveLength(1);

    const got = await get(`/v1/reports/usage/actuals?${MONDAY}`);
    expect(got.json<UsageActualsResponse>().actuals?.rows.map((x) => x.ingredientName)).toEqual([
      'Mozzarella',
      'PEPPERONI',
      'Turkey',
    ]);

    const v = (await report()).variance;
    expect(v?.rows.slice(0, 3)).toEqual([
      // +1 oz of 10.55: 9.48%; 1 oz × $4.00/lb ÷ 16 = 25¢.
      {
        ingredientKey: 'pepperoni',
        name: 'Pepperoni',
        theoreticalMilliOunces: 10550,
        actualMilliOunces: 11550,
        varianceMilliOunces: 1000,
        varianceBps: 948,
        costCentsPerLb: 400,
        varianceCents: 25,
      },
      // +0.5 oz of 5.5: 9.09%; no cost, sorted as $0 with more ounces than the cheese.
      {
        ingredientKey: 'sw_add_turkey',
        name: 'Turkey',
        theoreticalMilliOunces: 5500,
        actualMilliOunces: 6000,
        varianceMilliOunces: 500,
        varianceBps: 909,
        costCentsPerLb: null,
        varianceCents: null,
      },
      // −1 oz of 48: −2.08%; −1 oz × 8¢/lb ÷ 16 = −0.5¢, half away from zero: −1¢.
      {
        ingredientKey: 'Cheese',
        name: 'Cheese',
        theoreticalMilliOunces: 48000,
        actualMilliOunces: 47000,
        varianceMilliOunces: -1000,
        varianceBps: -208,
        costCentsPerLb: 8,
        varianceCents: -1,
      },
    ]);
    expect(v?.rows).toHaveLength(21);
    expect(v?.rows.slice(3).every((x) => x.actualMilliOunces === null)).toBe(true);
    expect(v?.totals).toEqual({
      theoreticalMilliOunces: 64050,
      actualMilliOunces: 64550,
      varianceMilliOunces: 500,
      varianceCents: 24,
      unfavourableCents: 25,
      favourableCents: -1,
      costed: 2,
      notCosted: 1,
      notImported: 18,
    });
  });

  it('downloads usage and variance as CSV', async () => {
    const usage = await get(`/v1/reports/usage/usage.csv?${MONDAY}`);
    expect(usage.statusCode).toBe(200);
    expect(usage.headers['content-disposition']).toBe(
      'attachment; filename="usage-usage-2026-11-09-to-2026-11-09.csv"',
    );
    const lines = usage.body.split('\r\n');
    expect(lines[0]).toBe('Ingredient,Code,Theoretical oz,Theoretical lb');
    expect(lines[1]).toBe('Dough,Dough,120.000,7.500');
    // 10.55 oz is 0.659375 lb.
    expect(lines[4]).toBe('Pepperoni,pepperoni,10.550,0.659');
    const variance = await get(`/v1/reports/usage/variance.csv?${MONDAY}`);
    expect(variance.statusCode).toBe(200);
    expect(variance.body.split('\r\n').slice(0, 5)).toEqual([
      'Ingredient,Code,Theoretical oz,Actual oz,Variance oz,Variance %,Cost per lb,Variance $',
      'Pepperoni,pepperoni,10.550,11.550,1.000,9.48,4.00,0.25',
      'Turkey,sw_add_turkey,5.500,6.000,0.500,9.09,,',
      'Cheese,Cheese,48.000,47.000,-1.000,-2.08,0.08,-0.01',
      'Dough,Dough,120.000,,,,,',
    ]);
    expect((await get(`/v1/reports/usage/nothing.csv?${MONDAY}`)).statusCode).toBe(404);
  });

  it('a new import for the period replaces it; a removal is audited', async () => {
    const put = await send('PUT', `/v1/reports/usage/actuals?${MONDAY}`, {
      source: 'TYPED',
      rows: [
        {
          ingredientKey: 'ham',
          ingredientName: 'Ham',
          actualMilliOunces: 6000,
          costCentsPerLb: 1000,
        },
      ],
    });
    expect(put.statusCode, put.body).toBe(200);
    const v = (await report()).variance;
    expect(v?.source).toBe('TYPED');
    expect(v?.rows[0]).toMatchObject({
      ingredientKey: 'ham',
      varianceMilliOunces: 0,
      varianceCents: 0,
    });
    expect(v?.rows.filter((x) => x.actualMilliOunces !== null)).toHaveLength(1);

    const del = await send(
      'DELETE',
      `/v1/reports/usage/actuals?${MONDAY}`,
      undefined,
      'owner',
      null,
    );
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ deleted: 1 });
    expect((await report()).variance).toBeNull();
    const actions = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id'])
      .where('location_id', '=', location)
      .where('action', 'like', 'USAGE_ACTUALS_%')
      .orderBy('occurred_at')
      .orderBy('action', 'desc')
      .execute();
    expect(actions.map((a) => a.action)).toEqual([
      'USAGE_ACTUALS_SAVED',
      'USAGE_ACTUALS_SAVED',
      'USAGE_ACTUALS_DELETED',
    ]);
    expect(actions[2]?.actor_employee_id).toBe(staff.owner.employeeId);
  });
});
