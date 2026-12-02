import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HourlyReportSchema,
  SummaryReportSchema,
  type SummaryChoiceRow,
  type SummaryReport,
} from '@cassidys/contracts';
import { cassidysMenuInput, ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { HourlyReportStore } from '../src/reports/hourly';
import { SalesReportStore } from '../src/reports/sales';
import { SummaryReportStore } from '../src/reports/summary';
import { ITEMS, SIZES, reportShop, writeOrder, type ReportShop } from './helpers/report-orders';

/**
 * RPT-S1 to S3 (owner, 2026-12-01: "the hourly reports, menu group split by order type,
 * ingredient dollars and quantity by group and size, menu group sizes", as SelbySoft's
 * business summary has them). Monday 2026-11-09 in Watsonville (PST, UTC−8), every figure by
 * hand:
 *
 *  O1 pickup   11:10 AM  Combination Large ×2 at 30.00, coupon −5.00            net 55.00
 *  O2 delivery 11:40 AM  Cheese Pizza Large, pan crust +3.00, pepperoni +3.00 = 26.00;
 *                        2 Liter Soda 5.00 (Coke); Garlic Twists Large 9.00      net 40.00
 *  O3 dine-in  12:05 PM  Cheese Pizza Medium 15.00, regular crust (default), left-half
 *                        pepperoni +1.50 = 16.50; Bread Sticks 8.00; 16 oz Soda 2.50 (Sprite)
 *                                                                               net 27.00
 *  O4 dine-in  12:50 PM  Ham Sandwich 9.89, comes with lettuce and mayo (defaults), extra ham
 *                        +2.00, no tomato = 11.89                               net 11.89
 *  O5 pickup   never recorded as sent: Bread Sticks 8.00 (untimed)              net  8.00
 *  O6 pickup    1:15 AM Tuesday, still Monday's: Bread Sticks 8.00              net  8.00
 *  a cancelled dine-in Combination 30.00 sent at 12:10 PM (never counted).
 * Net 55 + 40 + 27 + 11.89 + 8 + 8 = 149.89 over 6 orders and 11 units.
 */
const base = testDatabaseBaseUrl();
const menu = cassidysMenuInput('names');
const nameOf = (id: string) => menu.modifiers.find((m) => m.id === id)?.name ?? id;
const ITEM = {
  ...ITEMS,
  twists: { id: 'garlic_twists', name: 'Garlic Twists' },
  twoLiter: { id: 'soda_2l', name: '2 Liter Soda' },
  bottle: { id: 'soda_16oz', name: '16 oz Bottled Soda' },
  ham: { id: 'sandwich_ham', name: 'Ham Sandwich' },
};
const MEDIUM = { id: 'medium', name: 'Medium' };

describe.skipIf(!base)('SelbySoft parity: menu groups, ingredients, hour by hour', () => {
  let db: Db, shop: ReportShop;
  const monday = { from: '2026-11-09', to: '2026-11-09' };
  const at = new Date('2026-11-10T18:00:00Z');

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_selbysoft'),
    });
    await resetAndMigrate(db);
    shop = await reportShop(db);
    const day = '2026-11-09';
    await writeOrder(db, shop, {
      date: day,
      type: 'PICKUP',
      sentAt: '2026-11-09T19:10:00Z',
      lines: [{ item: ITEMS.combination, cents: 3000, quantity: 2 }],
      discounts: [{ kind: 'COUPON', label: 'PIZZA5', cents: 500 }],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'DELIVERY',
      sentAt: '2026-11-09T19:40:00Z',
      lines: [
        {
          item: ITEMS.cheese,
          cents: 2000,
          modifiers: [
            { id: 'crust_pan', name: 'Pan crust', cents: 300 },
            { id: 'pepperoni', name: 'Pepperoni', cents: 300 },
          ],
        },
        {
          item: ITEM.twoLiter,
          size: SIZES.regular,
          cents: 500,
          modifiers: [{ id: 'coke', name: 'Coke' }],
        },
        { item: ITEM.twists, size: SIZES.large, cents: 900 },
      ],
      fees: [{ kind: 'DELIVERY', label: 'Delivery fee', cents: 300, taxable: true }],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'DINE_IN',
      sentAt: '2026-11-09T20:05:00Z',
      lines: [
        {
          item: ITEMS.cheese,
          size: MEDIUM,
          cents: 1500,
          modifiers: [
            { id: 'crust_regular', name: 'Regular crust (default)', included: true },
            { id: 'pepperoni', name: 'Pepperoni (left)', cents: 150, portion: 'LEFT' },
          ],
        },
        { item: ITEMS.sticks, size: SIZES.regular, cents: 800 },
        {
          item: ITEM.bottle,
          size: SIZES.regular,
          cents: 250,
          modifiers: [{ id: 'sprite', name: 'Sprite' }],
        },
      ],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'DINE_IN',
      sentAt: '2026-11-09T20:50:00Z',
      lines: [
        {
          item: ITEM.ham,
          size: SIZES.regular,
          cents: 989,
          modifiers: [
            { id: 'sw_lettuce', name: 'Lettuce (default)', included: true },
            { id: 'sw_mayo', name: 'Mayo (default)', included: true },
            { id: 'sw_add_ham', name: 'Extra ham', cents: 200 },
            { id: 'sw_tomato', name: 'No tomato', action: 'REMOVE' },
          ],
        },
      ],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'PICKUP',
      lines: [{ item: ITEMS.sticks, size: SIZES.regular, cents: 800 }],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'PICKUP',
      sentAt: '2026-11-10T09:15:00Z',
      lines: [{ item: ITEMS.sticks, size: SIZES.regular, cents: 800 }],
    });
    await writeOrder(db, shop, {
      date: day,
      type: 'DINE_IN',
      status: 'CANCELLED',
      sentAt: '2026-11-09T20:10:00Z',
      lines: [{ item: ITEMS.combination, cents: 3000 }],
    });
  });
  afterAll(async () => {
    await db.destroy();
  });

  const summary = async (): Promise<SummaryReport> =>
    SummaryReportSchema.parse(await new SummaryReportStore(db).report(shop.locationId, monday, at));
  const types = (
    pickup: [number, number, number, number, number],
    delivery: [number, number, number, number, number],
    dineIn: [number, number, number, number, number],
  ) =>
    (
      [
        ['PICKUP', pickup],
        ['DELIVERY', delivery],
        ['DINE_IN', dineIn],
      ] as const
    ).map(([fulfillmentType, [units, unitShareBps, netCents, shareBps, averagePriceCents]]) => ({
      fulfillmentType,
      units,
      unitShareBps,
      netCents,
      shareBps,
      averagePriceCents,
    }));
  const size = (
    key: string,
    name: string,
    [units, unitShareBps, netCents, shareBps, averagePriceCents]: [
      number,
      number,
      number,
      number,
      number,
    ],
  ) => ({ key, name, units, unitShareBps, netCents, shareBps, averagePriceCents });

  it('splits each menu group by order type and by size, as SelbySoft does', async () => {
    const r = await summary();
    expect(r.totals).toMatchObject({ orders: 6, netCents: 14989 });
    expect(r.groups).toEqual([
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        units: 2,
        unitShareBps: 1818, // 2 of 11
        netCents: 5500,
        shareBps: 3669, // 55.00 / 149.89
        averagePriceCents: 2750,
        byType: types([2, 10000, 5500, 10000, 2750], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0]),
        sizes: [size('size:large', 'Large', [2, 10000, 5500, 10000, 2750])],
      },
      {
        categoryId: 'pizza',
        name: 'Build Your Own Pizza',
        units: 2,
        unitShareBps: 1818,
        netCents: 4250,
        shareBps: 2835,
        averagePriceCents: 2125,
        // 26.00 of 42.50 is 61.18%; 16.50 is 38.82%.
        byType: types([0, 0, 0, 0, 0], [1, 5000, 2600, 6118, 2600], [1, 5000, 1650, 3882, 1650]),
        // The pan crust makes the Large a "Large Pan", as SelbySoft's sizes.
        sizes: [
          size('size:large:pan', 'Large Pan', [1, 5000, 2600, 6118, 2600]),
          size('size:medium', 'Medium', [1, 5000, 1650, 3882, 1650]),
        ],
      },
      {
        categoryId: 'appetizers',
        name: 'Appetizers',
        units: 4,
        unitShareBps: 3636,
        netCents: 3300,
        shareBps: 2202,
        averagePriceCents: 825,
        // The untimed Bread Sticks count here as everywhere in the summary.
        byType: types(
          [2, 5000, 1600, 4848, 800],
          [1, 2500, 900, 2727, 900],
          [1, 2500, 800, 2424, 800],
        ),
        // An item in one size is its name; one in two sizes has the size in brackets.
        sizes: [
          size('item:breadsticks', 'Bread Sticks', [3, 7500, 2400, 7273, 800]),
          size('item:garlic_twists:large', 'Garlic Twists (Large)', [1, 2500, 900, 2727, 900]),
        ],
      },
      {
        categoryId: 'sandwiches',
        name: 'Sandwiches',
        units: 1,
        unitShareBps: 909,
        netCents: 1189,
        shareBps: 793,
        averagePriceCents: 1189,
        byType: types([0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [1, 10000, 1189, 10000, 1189]),
        sizes: [size('item:sandwich_ham', 'Ham Sandwich', [1, 10000, 1189, 10000, 1189])],
      },
      {
        categoryId: 'drinks',
        name: 'Beverages',
        units: 2,
        unitShareBps: 1818,
        netCents: 750,
        shareBps: 500,
        averagePriceCents: 375,
        byType: types([0, 0, 0, 0, 0], [1, 5000, 500, 6667, 500], [1, 5000, 250, 3333, 250]),
        sizes: [
          size('item:soda_2l', '2 Liter Soda', [1, 5000, 500, 6667, 500]),
          size('item:soda_16oz', '16 oz Bottled Soda', [1, 5000, 250, 3333, 250]),
        ],
      },
    ]);
    for (const g of r.groups) {
      const sum = (rows: { units: number; netCents: number }[]) => [
        rows.reduce((s, x) => s + x.units, 0),
        rows.reduce((s, x) => s + x.netCents, 0),
      ];
      expect(sum(g.byType ?? [])).toEqual([g.units, g.netCents]);
      expect(sum(g.sizes ?? [])).toEqual([g.units, g.netCents]);
    }
  });

  it('gives every topping its dollars and its count by group and size', async () => {
    const r = await summary();
    const pepperoni = r.ingredients.find((i) => i.modifierId === 'pepperoni');
    // The two Combinations' recipe (24, nothing charged), the pan Large's (12, 3.00) and the
    // Medium's left half (6, 1.50).
    expect(pepperoni).toEqual({
      modifierId: 'pepperoni',
      name: nameOf('pepperoni'),
      timesTwelfths: 42,
      recipeTwelfths: 24,
      addedTwelfths: 18,
      extraTwelfths: 0,
      lightTwelfths: 0,
      removedTwelfths: 0,
      chargedCents: 450,
      groups: [
        {
          categoryId: 'specialty_pizza',
          name: 'Specialty Pizzas',
          timesTwelfths: 24,
          chargedCents: 0,
          sizes: [{ key: 'size:large', name: 'Large', timesTwelfths: 24, chargedCents: 0 }],
        },
        {
          categoryId: 'pizza',
          name: 'Build Your Own Pizza',
          timesTwelfths: 18,
          chargedCents: 450,
          sizes: [
            { key: 'size:large:pan', name: 'Large Pan', timesTwelfths: 12, chargedCents: 300 },
            { key: 'size:medium', name: 'Medium', timesTwelfths: 6, chargedCents: 150 },
          ],
        },
      ],
    });
    // A recipe-only topping: the two Combinations, nothing charged.
    expect(r.ingredients.find((i) => i.modifierId === 'salami')).toMatchObject({
      timesTwelfths: 24,
      chargedCents: 0,
      groups: [{ categoryId: 'specialty_pizza', timesTwelfths: 24, chargedCents: 0 }],
    });
    for (const i of r.ingredients) {
      const groups = i.groups ?? [];
      expect(groups.reduce((s, g) => s + g.timesTwelfths, 0)).toBe(i.timesTwelfths);
      expect(groups.reduce((s, g) => s + g.chargedCents, 0)).toBe(i.chargedCents);
      for (const g of groups) {
        expect(g.sizes.reduce((s, z) => s + z.timesTwelfths, 0)).toBe(g.timesTwelfths);
        expect(g.sizes.reduce((s, z) => s + z.chargedCents, 0)).toBe(g.chargedCents);
      }
    }
  });

  it('lists the other choices (crust, soda flavour, sandwich extras) by group and size', async () => {
    const r = await summary();
    const byId = new Map((r.choices ?? []).map((c) => [c.modifierId, c]));
    const choice = (
      modifierId: string,
      times: number,
      more: { default?: number; removed?: number; charged?: number },
      groups: SummaryChoiceRow['groups'],
    ): SummaryChoiceRow => ({
      modifierId,
      name: nameOf(modifierId),
      timesTwelfths: times,
      defaultTwelfths: more.default ?? 0,
      removedTwelfths: more.removed ?? 0,
      chargedCents: more.charged ?? 0,
      groups,
    });
    const one = (
      categoryId: string,
      name: string,
      key: string,
      sizeName: string,
      charged = 0,
    ): SummaryChoiceRow['groups'] => [
      {
        categoryId,
        name,
        timesTwelfths: 12,
        chargedCents: charged,
        sizes: [{ key, name: sizeName, timesTwelfths: 12, chargedCents: charged }],
      },
    ];
    expect(byId.get('crust_pan')).toEqual(
      choice(
        'crust_pan',
        12,
        { charged: 300 },
        one('pizza', 'Build Your Own Pizza', 'size:large:pan', 'Large Pan', 300),
      ),
    );
    expect(byId.get('crust_regular')).toEqual(
      choice(
        'crust_regular',
        12,
        { default: 12 },
        one('pizza', 'Build Your Own Pizza', 'size:medium', 'Medium'),
      ),
    );
    expect(byId.get('coke')).toEqual(
      choice('coke', 12, {}, one('drinks', 'Beverages', 'item:soda_2l', '2 Liter Soda')),
    );
    expect(byId.get('sprite')).toEqual(
      choice('sprite', 12, {}, one('drinks', 'Beverages', 'item:soda_16oz', '16 oz Bottled Soda')),
    );
    expect(byId.get('sw_add_ham')).toEqual(
      choice(
        'sw_add_ham',
        12,
        { charged: 200 },
        one('sandwiches', 'Sandwiches', 'item:sandwich_ham', 'Ham Sandwich', 200),
      ),
    );
    expect(byId.get('sw_mayo')).toEqual(
      choice(
        'sw_mayo',
        12,
        { default: 12 },
        one('sandwiches', 'Sandwiches', 'item:sandwich_ham', 'Ham Sandwich'),
      ),
    );
    // "No tomato" is counted as taken off, and nowhere else.
    expect(byId.get('sw_tomato')).toEqual(choice('sw_tomato', 0, { removed: 12 }, []));
    // Pizza toppings are never choices; the cancelled order adds nothing.
    expect(byId.has('pepperoni')).toBe(false);
    expect([...byId.keys()].sort()).toEqual(
      [
        'coke',
        'crust_pan',
        'crust_regular',
        'sprite',
        'sw_add_ham',
        'sw_lettuce',
        'sw_mayo',
        'sw_tomato',
      ].sort(),
    );
    // Most times first, then by name.
    const times = (r.choices ?? []).map((c) => c.timesTwelfths);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('breaks the day into hours and half hours, by menu group and order type', async () => {
    const r = HourlyReportSchema.parse(
      await new HourlyReportStore(db).report(shop.locationId, monday, at),
    );
    const half = (count: number, netCents: number) => ({ count, netCents });
    const none = half(0, 0);
    expect(r.totals).toEqual({ orders: 6, netCents: 14989 });
    expect(r.untimed).toEqual({ orders: 1, netCents: 800 });
    // In the order of the business day: 11 AM, noon, then 1 AM (after midnight, still Monday).
    expect(r.hours.map((h) => h.hour)).toEqual([11, 12, 1]);
    expect(r.hours[0]).toEqual({
      hour: 11,
      orders: 2,
      netCents: 9500,
      shareBps: 6338, // 95.00 / 149.89
      first: half(1, 5500),
      second: half(1, 4000),
      groups: [
        {
          categoryId: 'specialty_pizza',
          name: 'Specialty Pizzas',
          fulfillmentType: 'PICKUP',
          units: 2,
          netCents: 5500,
          unitShareBps: 10000,
          first: half(2, 5500),
          second: none,
        },
        {
          categoryId: 'pizza',
          name: 'Build Your Own Pizza',
          fulfillmentType: 'DELIVERY',
          units: 1,
          netCents: 2600,
          unitShareBps: 5000,
          first: none,
          second: half(1, 2600),
        },
        {
          categoryId: 'appetizers',
          name: 'Appetizers',
          fulfillmentType: 'DELIVERY',
          units: 1,
          netCents: 900,
          unitShareBps: 2500, // 1 of the day's 4 appetizers
          first: none,
          second: half(1, 900),
        },
        {
          categoryId: 'drinks',
          name: 'Beverages',
          fulfillmentType: 'DELIVERY',
          units: 1,
          netCents: 500,
          unitShareBps: 5000,
          first: none,
          second: half(1, 500),
        },
      ],
      tickets: [
        {
          fulfillmentType: 'PICKUP',
          orders: 1,
          netCents: 5500,
          averageCents: 5500,
          first: half(1, 5500),
          second: none,
        },
        {
          fulfillmentType: 'DELIVERY',
          orders: 1,
          netCents: 4000,
          averageCents: 4000,
          first: none,
          second: half(1, 4000),
        },
      ],
    });
    expect(r.hours[1]).toEqual({
      hour: 12,
      orders: 2,
      netCents: 3889,
      shareBps: 2595,
      first: half(1, 2700),
      second: half(1, 1189),
      groups: [
        {
          categoryId: 'pizza',
          name: 'Build Your Own Pizza',
          fulfillmentType: 'DINE_IN',
          units: 1,
          netCents: 1650,
          unitShareBps: 5000,
          first: half(1, 1650),
          second: none,
        },
        {
          categoryId: 'sandwiches',
          name: 'Sandwiches',
          fulfillmentType: 'DINE_IN',
          units: 1,
          netCents: 1189,
          unitShareBps: 10000,
          first: none,
          second: half(1, 1189),
        },
        {
          categoryId: 'appetizers',
          name: 'Appetizers',
          fulfillmentType: 'DINE_IN',
          units: 1,
          netCents: 800,
          unitShareBps: 2500,
          first: half(1, 800),
          second: none,
        },
        {
          categoryId: 'drinks',
          name: 'Beverages',
          fulfillmentType: 'DINE_IN',
          units: 1,
          netCents: 250,
          unitShareBps: 5000,
          first: half(1, 250),
          second: none,
        },
      ],
      // 38.89 over 2 is 19.445: half up to 19.45.
      tickets: [
        {
          fulfillmentType: 'DINE_IN',
          orders: 2,
          netCents: 3889,
          averageCents: 1945,
          first: half(1, 2700),
          second: half(1, 1189),
        },
      ],
    });
    expect(r.hours[2]).toMatchObject({
      hour: 1,
      orders: 1,
      netCents: 800,
      shareBps: 534,
      first: half(1, 800),
      second: none,
      tickets: [{ fulfillmentType: 'PICKUP', orders: 1, netCents: 800 }],
    });
  });

  it('adds up to the sales report hour by hour and to the summary group by group', async () => {
    const r = HourlyReportSchema.parse(
      await new HourlyReportStore(db).report(shop.locationId, monday, at),
    );
    const sales = await new SalesReportStore(db).report(shop.locationId, monday, at);
    for (const h of r.hours) {
      const row = sales.hourly.find((s) => s.hour === h.hour);
      expect([h.orders, h.netCents]).toEqual([row?.orders, row?.netCents]);
      expect([h.first.count + h.second.count, h.first.netCents + h.second.netCents]).toEqual([
        h.orders,
        h.netCents,
      ]);
      expect(h.groups.reduce((s, g) => s + g.netCents, 0)).toBe(h.netCents);
      expect(h.tickets.reduce((s, t) => s + t.orders, 0)).toBe(h.orders);
    }
    expect(sales.totals.netCents).toBe(r.totals.netCents);
    // Each group's hours plus its untimed lines (the 8.00 Bread Sticks) are the summary's.
    const s = await summary();
    for (const g of s.groups) {
      const hours = r.hours
        .flatMap((h) => h.groups)
        .filter((x) => x.categoryId === g.categoryId)
        .reduce((sum, x) => sum + x.netCents, 0);
      expect(hours + (g.categoryId === 'appetizers' ? 800 : 0)).toBe(g.netCents);
    }
  });

  it('is empty, not broken, for a day with no sales', async () => {
    const r = await new HourlyReportStore(db).report(
      shop.locationId,
      { from: '2026-11-02', to: '2026-11-02' },
      at,
    );
    expect(r).toMatchObject({
      totals: { orders: 0, netCents: 0 },
      hours: [],
      untimed: { orders: 0, netCents: 0 },
    });
  });
});
