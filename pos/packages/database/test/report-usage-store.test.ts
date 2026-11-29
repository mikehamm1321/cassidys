import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrderSnapshotSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { UsageActualsError, UsageReportStore } from '../src/reports/usage';
import { ITEMS, SIZES, reportShop, writeOrder, type ReportShop } from './helpers/report-orders';

/**
 * ADR-0020: the usage report on a real database. Which orders count (the sales reports'
 * rule: business date, not a draft, not cancelled, the newest revision), the coverage list,
 * when the weights last changed, and the ProfitPlus rows: stored for one period, replaced by
 * a new import in one go, removed, each with its audit entry. Every figure by hand from the
 * recipe rows below (thousandths of an ounce).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('usage and variance store (ADR-0020)', () => {
  let db: Db;
  let shop: ReportShop;
  let store: UsageReportStore;
  const clock = fakeClock('2026-11-21T18:00:00Z');
  const deps = { clock, idGen: systemIdGen };
  const day = { from: '2026-11-09', to: '2026-11-09' };
  const hawaiian = { id: 'pizza_hawaiian', name: 'Hawaiian' };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_usage'),
    });
    await resetAndMigrate(db);
    shop = await reportShop(db);
    store = new UsageReportStore(db);
    const recipe = (recipeKey: string, list: [string, number][]) =>
      list.map(([ingredient_key, milli_ounces], position) => ({
        location_id: shop.locationId,
        recipe_key: recipeKey,
        ingredient_key,
        size_key: 'large',
        position,
        milli_ounces,
      }));
    await db
      .insertInto('recipe_portions')
      .values([
        ...recipe('byo', [
          ['Dough', 20000],
          ['Pizza Sauce', 6000],
          ['Cheese', 8000],
          ['pepperoni', 4000],
        ]),
        // No linguica row: a missing weight on every Combination.
        ...recipe('pizza_combination', [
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
        ...recipe('pizza_hawaiian', [
          ['Dough', 20000],
          ['Pizza Sauce', 6000],
          ['Cheese', 8000],
          ['ham', 4000],
          ['pineapple', 3000],
        ]),
      ])
      .execute();
    const saved = (at: string) => ({
      id: systemIdGen.next(),
      location_id: shop.locationId,
      occurred_at: new Date(at),
      actor_employee_id: null,
      device_id: null,
      action: 'RECIPE_AMOUNTS_SAVED',
      target_type: 'recipe',
      target_id: 'byo',
      reason: null,
      details: JSON.stringify({}),
      request_id: null,
    });
    await db
      .insertInto('audit_logs')
      .values([saved('2026-11-11T09:00:00Z'), saved('2026-11-20T10:00:00Z')])
      .execute();

    const combination = { item: ITEMS.combination, cents: 2000 };
    // Counted on Monday 2026-11-09: one Combination, and an order saved first as a
    // Combination, then changed to a Hawaiian (its newest revision is read), bread sticks.
    await writeOrder(db, shop, { date: '2026-11-09', lines: [combination] });
    const changed = await writeOrder(db, shop, { date: '2026-11-09', lines: [combination] });
    const first = await db
      .selectFrom('order_revisions')
      .selectAll()
      .where('order_id', '=', changed)
      .executeTakeFirstOrThrow();
    const snapshot = OrderSnapshotSchema.parse(first.snapshot);
    if (!snapshot.quote.ok) throw new Error('fixture');
    const next = {
      ...snapshot,
      revision: 2,
      cart: {
        ...snapshot.cart,
        lines: snapshot.cart.lines.map((l) => ({ ...l, itemId: hawaiian.id })),
      },
      quote: {
        ...snapshot.quote,
        lines: snapshot.quote.lines.map((l) => ({
          ...l,
          itemId: hawaiian.id,
          itemName: hawaiian.name,
        })),
      },
    };
    await db
      .insertInto('order_revisions')
      .values({
        order_id: changed,
        revision: 2,
        snapshot: JSON.stringify(next),
        device_id: first.device_id,
        employee_id: null,
        created_at: new Date('2026-11-09T20:05:00Z'),
      })
      .execute();
    await writeOrder(db, shop, {
      date: '2026-11-09',
      lines: [{ item: ITEMS.sticks, size: SIZES.regular, cents: 500 }],
    });
    // Never counted: a draft, a cancelled order, and the day before.
    await writeOrder(db, shop, { date: '2026-11-09', status: 'DRAFT', lines: [combination] });
    await writeOrder(db, shop, { date: '2026-11-09', status: 'CANCELLED', lines: [combination] });
    await writeOrder(db, shop, { date: '2026-11-08', lines: [combination] });
  });
  afterAll(async () => {
    await db.destroy();
  });

  const theoretical = [
    ['Dough', 40000],
    ['Cheese', 16000],
    ['Pizza Sauce', 12000],
    ['Ham', 4000],
    ['Pineapple', 3000],
    ['Mushroom', 2000],
    ['Sausage', 2000],
    ['Pepperoni', 1500],
    ['Bell Pepper', 1000],
    ['Salami', 1000],
    ['White Onion', 1000],
    ['Black Olives', 500],
  ];

  it('counts the sent orders of the day, each as last saved, and says what had no weight', async () => {
    const r = await store.report(shop.locationId, day, clock.now());
    expect(r.usage.map((u) => [u.name, u.theoreticalMilliOunces])).toEqual(theoretical);
    expect(r.usage.every((u) => u.theoretical24ths === u.theoreticalMilliOunces * 24)).toBe(true);
    expect(r.coverage).toEqual({
      weighedQuantity: 2,
      noWeight: [
        {
          itemId: 'breadsticks',
          itemName: 'Bread Sticks',
          sizeKey: 'regular',
          sizeName: 'Regular',
          quantity: 1,
        },
      ],
      missingWeights: [
        {
          ingredientKey: 'linguica',
          name: 'Linguica',
          itemId: 'pizza_combination',
          itemName: 'Combination',
          sizeKey: 'large',
          sizeName: 'Large',
          quantity: 1,
        },
      ],
    });
    expect(r.weights).toEqual({ basis: 'CURRENT', lastSavedAt: '2026-11-20T10:00:00.000Z' });
    expect(r.timeZone).toBe('America/Los_Angeles');
    expect(r.known.map((k) => k.ingredientKey).sort()).toEqual(
      [
        'Cheese',
        'Dough',
        'Pizza Sauce',
        'bell_pepper',
        'black_olives',
        'ham',
        'mushroom',
        'pepperoni',
        'pineapple',
        'salami',
        'sausage',
        'white_onion',
      ].sort(),
    );
    expect(r.variance).toBeNull();
  });

  it('two days add up; the day before alone is one Combination', async () => {
    const before = await store.report(
      shop.locationId,
      { from: '2026-11-08', to: '2026-11-08' },
      clock.now(),
    );
    expect(before.usage.find((u) => u.ingredientKey === 'Dough')?.theoreticalMilliOunces).toBe(
      20000,
    );
    const both = await store.report(
      shop.locationId,
      { from: '2026-11-08', to: '2026-11-09' },
      clock.now(),
    );
    expect(both.usage.find((u) => u.ingredientKey === 'Dough')?.theoreticalMilliOunces).toBe(60000);
  });

  it('stores ProfitPlus rows for the period and shows the variance for exactly that period', async () => {
    const saved = await store.saveActuals(
      shop.locationId,
      day,
      {
        source: 'CSV',
        rows: [
          {
            ingredientKey: 'pepperoni',
            ingredientName: 'Pepperoni',
            actualMilliOunces: 2000,
            costCentsPerLb: 400,
          },
          {
            ingredientKey: 'Cheese',
            ingredientName: 'Mozzarella',
            actualMilliOunces: 15000,
            costCentsPerLb: null,
          },
          {
            ingredientKey: 'ham',
            ingredientName: 'Ham',
            actualMilliOunces: 4500,
            costCentsPerLb: 1000,
          },
        ],
      },
      { employeeId: shop.actor.employeeId, deviceId: shop.actor.deviceId, requestId: 'req-1' },
      deps,
    );
    expect(saved).toMatchObject({
      from: '2026-11-09',
      to: '2026-11-09',
      source: 'CSV',
      importedAt: '2026-11-21T18:00:00.000Z',
      importedBy: { employeeId: shop.actor.employeeId, name: 'Synthetic manager' },
    });
    expect(saved.rows.map((r) => r.ingredientName)).toEqual(['Ham', 'Mozzarella', 'Pepperoni']);

    const r = await store.report(shop.locationId, day, clock.now());
    const v = r.variance;
    expect(v?.batchId).toBe(saved.batchId);
    expect(v?.rows.slice(0, 3)).toEqual([
      // +0.5 oz of 4: 12.50%; 0.5 oz × $10.00/lb ÷ 16 = 31.25¢ → 31¢.
      {
        ingredientKey: 'ham',
        name: 'Ham',
        theoreticalMilliOunces: 4000,
        actualMilliOunces: 4500,
        varianceMilliOunces: 500,
        varianceBps: 1250,
        costCentsPerLb: 1000,
        varianceCents: 31,
      },
      // +0.5 oz of 1.5: 33.33%; 0.5 oz × $4.00/lb ÷ 16 = 12.5¢ → 13¢ (half up).
      {
        ingredientKey: 'pepperoni',
        name: 'Pepperoni',
        theoreticalMilliOunces: 1500,
        actualMilliOunces: 2000,
        varianceMilliOunces: 500,
        varianceBps: 3333,
        costCentsPerLb: 400,
        varianceCents: 13,
      },
      // −1 oz of 16: −6.25%, no cost.
      {
        ingredientKey: 'Cheese',
        name: 'Cheese',
        theoreticalMilliOunces: 16000,
        actualMilliOunces: 15000,
        varianceMilliOunces: -1000,
        varianceBps: -625,
        costCentsPerLb: null,
        varianceCents: null,
      },
    ]);
    // What ProfitPlus's rows did not list: no actual, most used first.
    expect(v?.rows.slice(3).map((x) => [x.name, x.actualMilliOunces])).toEqual([
      ['Dough', null],
      ['Pizza Sauce', null],
      ['Pineapple', null],
      ['Mushroom', null],
      ['Sausage', null],
      ['Bell Pepper', null],
      ['Salami', null],
      ['White Onion', null],
      ['Black Olives', null],
    ]);
    expect(v?.totals).toEqual({
      theoreticalMilliOunces: 21500,
      actualMilliOunces: 21500,
      varianceMilliOunces: 0,
      varianceCents: 44,
      unfavourableCents: 44,
      favourableCents: 0,
      costed: 2,
      notCosted: 1,
      notImported: 9,
    });
    // Another period (two days) has no import of its own.
    const two = await store.report(
      shop.locationId,
      { from: '2026-11-08', to: '2026-11-09' },
      clock.now(),
    );
    expect(two.variance).toBeNull();
  });

  it('a new import for the period replaces its rows; each import and removal is audited', async () => {
    const first = await store.actuals(shop.locationId, day);
    const again = await store.saveActuals(
      shop.locationId,
      day,
      {
        source: 'TYPED',
        rows: [
          {
            ingredientKey: 'Cheese',
            ingredientName: 'Cheese',
            actualMilliOunces: 16000,
            costCentsPerLb: 320,
          },
        ],
      },
      { employeeId: shop.actor.employeeId },
      deps,
    );
    expect(again.rows).toEqual([
      {
        ingredientKey: 'Cheese',
        ingredientName: 'Cheese',
        actualMilliOunces: 16000,
        costCentsPerLb: 320,
      },
    ]);
    expect(again.source).toBe('TYPED');
    expect(again.batchId).not.toBe(first?.batchId);
    const audits = await db
      .selectFrom('audit_logs')
      .select(['action', 'target_type', 'target_id', 'details', 'actor_employee_id'])
      .where('location_id', '=', shop.locationId)
      .where('action', 'like', 'USAGE_ACTUALS_%')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute();
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      action: 'USAGE_ACTUALS_SAVED',
      target_type: 'usage_actuals',
      target_id: '2026-11-09..2026-11-09',
      actor_employee_id: shop.actor.employeeId,
      details: {
        from: '2026-11-09',
        to: '2026-11-09',
        source: 'TYPED',
        batchId: again.batchId,
        rowsBefore: 3,
        batchBefore: first?.batchId,
        rowsAfter: 1,
        costed: 1,
      },
    });

    expect(
      await store.deleteActuals(shop.locationId, day, { employeeId: shop.actor.employeeId }, deps),
    ).toEqual({ deleted: 1 });
    expect(await store.actuals(shop.locationId, day)).toBeNull();
    // Nothing left: nothing removed, nothing audited.
    expect(
      await store.deleteActuals(shop.locationId, day, { employeeId: shop.actor.employeeId }, deps),
    ).toEqual({ deleted: 0 });
    const after = await db
      .selectFrom('audit_logs')
      .select(['action', 'details'])
      .where('location_id', '=', shop.locationId)
      .where('action', '=', 'USAGE_ACTUALS_DELETED')
      .execute();
    expect(after).toEqual([
      {
        action: 'USAGE_ACTUALS_DELETED',
        details: { from: '2026-11-09', to: '2026-11-09', batchId: again.batchId, rows: 1 },
      },
    ]);
    expect((await store.report(shop.locationId, day, clock.now())).variance).toBeNull();
  });

  it('refuses a row that is not one of the shop’s recipe ingredients, and keeps what was there', async () => {
    await store.saveActuals(
      shop.locationId,
      day,
      {
        source: 'CSV',
        rows: [
          {
            ingredientKey: 'ham',
            ingredientName: 'Ham',
            actualMilliOunces: 1,
            costCentsPerLb: null,
          },
        ],
      },
      { employeeId: shop.actor.employeeId },
      deps,
    );
    const refused = store.saveActuals(
      shop.locationId,
      day,
      {
        source: 'CSV',
        rows: [
          {
            ingredientKey: 'pepperoni',
            ingredientName: 'Pepperoni',
            actualMilliOunces: 1,
            costCentsPerLb: null,
          },
          {
            ingredientKey: 'napkins',
            ingredientName: 'Napkins',
            actualMilliOunces: 1,
            costCentsPerLb: null,
          },
        ],
      },
      { employeeId: shop.actor.employeeId },
      deps,
    );
    await expect(refused).rejects.toBeInstanceOf(UsageActualsError);
    await expect(refused).rejects.toMatchObject({
      issues: [
        {
          path: 'rows.1.ingredientKey',
          message: 'Row 2: "Napkins" is not an ingredient in the shop\'s recipes.',
        },
      ],
    });
    expect((await store.actuals(shop.locationId, day))?.rows.map((r) => r.ingredientKey)).toEqual([
      'ham',
    ]);
  });

  it('the table itself refuses a negative amount or cost and a period that ends before it starts', async () => {
    const row = {
      location_id: shop.locationId,
      period_from: '2026-11-10',
      period_to: '2026-11-10',
      ingredient_key: 'ham',
      ingredient_name: 'Ham',
      actual_milli_ounces: 0,
      cost_cents_per_lb: null,
      source: 'CSV' as const,
      imported_by_employee_id: null,
      imported_at: new Date(),
      batch_id: systemIdGen.next(),
    };
    await expect(
      db
        .insertInto('usage_actuals')
        .values({ ...row, actual_milli_ounces: -1 })
        .execute(),
    ).rejects.toThrow();
    await expect(
      db
        .insertInto('usage_actuals')
        .values({ ...row, cost_cents_per_lb: -1 })
        .execute(),
    ).rejects.toThrow();
    await expect(
      db
        .insertInto('usage_actuals')
        .values({ ...row, period_to: '2026-11-09' })
        .execute(),
    ).rejects.toThrow();
    await db.insertInto('usage_actuals').values(row).execute();
    // One row per period and ingredient.
    await expect(db.insertInto('usage_actuals').values(row).execute()).rejects.toThrow();
  });
});
