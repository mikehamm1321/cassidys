import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CartLine,
  Fee,
  FulfillmentType,
  OrderSnapshot,
  PricedLine,
  SummaryReport,
} from '@cassidys/contracts';
import { SummaryReportSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { SalesReportStore } from '../src/reports/sales';
import { TrendReportStore } from '../src/reports/trend';
import { compareFigure, splitByWeights, SummaryReportStore } from '../src/reports/summary';

/**
 * Wave 16: the business summary. Orders are written through the order store with their
 * priced lines built by hand on Cassidy's menu (the specialties and their recipes), so every
 * figure below is worked out by hand from these lines. Business date Monday 2026-11-09:
 *
 *  A  counter pickup: 2 × Large Combination, extra pepperoni, no onion (unit 37.39 = 74.78),
 *     $3.00 manual discount on that line; 1 × Bread Sticks 8.49. Tax 7.83.
 *  B  phone delivery: 1 × Large ½ Combination / ½ Hawaiian (34.29) with light pineapple on
 *     the Hawaiian half; 1 × 2 Liter Soda 4.99; delivery fee 3.00. Tax 3.83.
 *  C  web pickup: 1 × Medium in thirds (All Meat with no sausage / Hawaiian / Cheese with
 *     mushroom on its third), 28.04. Tax 2.73.
 *  a cancelled dine-in Combination and a draft (never counted), and a Combination at
 *  another shop (never in this shop's report).
 * Sunday 2026-11-08 (the day before): a Large Cheese with pepperoni 24.99 (tax 2.44) and
 * Bread Sticks 8.49 (tax 0.83), both counter pickups.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('business summary (wave 16)', () => {
  let db: Db, store: SummaryReportStore;
  const clock = fakeClock('2026-11-10T18:00:00Z');
  const location = systemIdGen.next(),
    elsewhere = systemIdGen.next();
  const menuIds = new Map<string, string>();
  const actors = new Map<string, { deviceId: string; employeeId: string }>();

  async function addLocation(id: string): Promise<void> {
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    actors.set(id, actor);
    await db
      .insertInto('locations')
      .values({
        id,
        slug: id,
        name: 'Synthetic summary',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: id,
        kind: 'TERMINAL',
        name: 'Synthetic',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: id,
        display_name: 'Synthetic manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(id, cassidysMenuInput(id), { updatedBy: null });
    menuIds.set(id, (await menus.publish(id)).id);
  }

  /** A priced line as the engine would give it (only what the reports read matters). */
  function priced(
    lineId: string,
    item: { id: string; name: string },
    size: { id: string; name: string },
    quantity: number,
    components: PricedLine['components'],
    discountCents = 0,
  ): PricedLine {
    const unitCents = components.reduce((s, c) => s + c.cents, 0);
    return {
      lineId,
      itemId: item.id,
      itemName: item.name,
      variantId: size.id,
      variantName: size.name,
      sizeKey: size.id,
      quantity,
      taxCategoryId: 'prepared_food',
      components,
      unitCents,
      extendedCents: unitCents * quantity,
      discountCents,
      taxableCents: unitCents * quantity - discountCents,
      toppingCount: 0,
      kitchen: { name: item.name, modifiers: [] },
    };
  }

  async function order(opts: {
    date: string | null;
    channel?: OrderSnapshot['channel'];
    type?: FulfillmentType;
    status?: OrderSnapshot['fulfillmentStatus'];
    cart: CartLine[];
    lines: PricedLine[];
    taxCents: number;
    fees?: Fee[];
    loc?: string;
  }): Promise<void> {
    const loc = opts.loc ?? location;
    const actor = actors.get(loc);
    const menuVersionId = menuIds.get(loc);
    if (actor === undefined || menuVersionId === undefined) throw new Error('No such shop');
    // The hub holds a business date to the day it was recorded: noon in Watsonville.
    clock.set(`${opts.date ?? '2026-11-09'}T20:00:00Z`);
    const subtotalCents = opts.lines.reduce((s, l) => s + l.extendedCents, 0);
    const discountCents = opts.lines.reduce((s, l) => s + l.discountCents, 0);
    const fees = opts.fees ?? [];
    const feeCents = fees.reduce((s, f) => s + f.cents, 0);
    const discounted = opts.lines.filter((l) => l.discountCents > 0);
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: loc,
      revision: 1,
      channel: opts.channel ?? 'COUNTER',
      fulfillment: { type: opts.type ?? 'PICKUP' },
      fulfillmentStatus: opts.status ?? 'COMPLETED',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: opts.date,
      cart: { lines: opts.cart, couponCodes: [], declinedComplimentary: [] },
      menuVersionId,
      pricedAt: clock.nowIso(),
      submittedAt: opts.date === null ? null : clock.nowIso(),
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
      quote: {
        ok: true,
        menuVersionId,
        lines: opts.lines,
        adjustments:
          discountCents === 0
            ? []
            : [
                {
                  id: systemIdGen.next(),
                  kind: 'MANUAL',
                  label: 'Manual discount',
                  cents: -discountCents,
                  lineIds: discounted.map((l) => l.lineId),
                  requiresManager: false,
                },
              ],
        fees,
        taxes: [],
        subtotalCents,
        discountCents,
        feeCents,
        taxCents: opts.taxCents,
        totalCents: subtotalCents - discountCents + feeCents + opts.taxCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      actor,
      occurredAt: clock.now(),
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
    });
  }

  const LARGE = { id: 'large', name: 'Large' };
  const MEDIUM = { id: 'medium', name: 'Medium' };
  const REGULAR = { id: 'regular', name: 'Regular' };
  const COMBINATION = { id: 'pizza_combination', name: 'Combination' };
  const CHEESE = { id: 'pizza_cheese', name: 'Cheese Pizza' };
  const STICKS = { id: 'breadsticks', name: 'Bread Sticks' };
  const SODA = { id: 'soda_2l', name: '2 Liter Soda' };
  const base$ = (label: string, cents: number) => ({ kind: 'BASE' as const, label, cents });

  const combination = (lineId: string) => ({
    cart: {
      lineId,
      itemId: COMBINATION.id,
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    } as CartLine,
    line: priced(lineId, COMBINATION, LARGE, 1, [base$('Combination', 3429)]),
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_summary'),
    });
    await resetAndMigrate(db);
    store = new SummaryReportStore(db);
    await addLocation(location);
    await addLocation(elsewhere);

    // A: two Large Combinations with extra pepperoni and no onion, $3 off; bread sticks.
    await order({
      date: '2026-11-09',
      cart: [
        {
          lineId: 'a1',
          itemId: COMBINATION.id,
          variantId: 'large',
          quantity: 2,
          modifiers: [
            { modifierId: 'pepperoni', action: 'EXTRA', portion: 'WHOLE', quantity: 1 },
            { modifierId: 'white_onion', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
          ],
        },
        { lineId: 'a2', itemId: STICKS.id, variantId: 'regular', quantity: 1, modifiers: [] },
      ],
      lines: [
        priced(
          'a1',
          COMBINATION,
          LARGE,
          2,
          [
            base$('Combination', 3429),
            {
              kind: 'MODIFIER',
              label: 'Extra Pepperoni',
              cents: 310,
              modifierId: 'pepperoni',
              portion: 'WHOLE',
              action: 'EXTRA',
            },
            {
              kind: 'MODIFIER',
              label: 'No White Onion',
              cents: 0,
              modifierId: 'white_onion',
              portion: 'WHOLE',
              action: 'REMOVE',
            },
          ],
          300,
        ),
        priced('a2', STICKS, REGULAR, 1, [base$('Bread Sticks', 849)]),
      ],
      taxCents: 783,
    });

    // B: a phone delivery, ½ Combination / ½ Hawaiian with light pineapple, and a 2 liter.
    await order({
      date: '2026-11-09',
      channel: 'PHONE',
      type: 'DELIVERY',
      cart: [
        {
          lineId: 'b1',
          itemId: CHEESE.id,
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
                modifiers: [
                  { modifierId: 'pineapple', action: 'LIGHT', portion: 'WHOLE', quantity: 1 },
                ],
              },
            ],
          },
        },
        { lineId: 'b2', itemId: SODA.id, variantId: 'regular', quantity: 1, modifiers: [] },
      ],
      lines: [
        priced('b1', { id: CHEESE.id, name: '½ Combination / ½ Hawaiian' }, LARGE, 1, [
          base$('½ Combination / ½ Hawaiian', 3429),
          {
            kind: 'MODIFIER',
            label: 'Light Pineapple (right half)',
            cents: 0,
            modifierId: 'pineapple',
            portion: 'RIGHT',
            action: 'LIGHT',
          },
        ]),
        priced('b2', SODA, REGULAR, 1, [base$('2 Liter Soda', 499)]),
      ],
      fees: [{ kind: 'DELIVERY', label: 'Delivery fee, Zone A', cents: 300, taxable: false }],
      taxCents: 383,
    });

    // C: a web order, a Medium in thirds.
    await order({
      date: '2026-11-09',
      channel: 'WEB',
      cart: [
        {
          lineId: 'c1',
          itemId: CHEESE.id,
          variantId: 'medium',
          quantity: 1,
          modifiers: [],
          sections: {
            style: 'THIRDS',
            parts: [
              {
                portion: 'T1',
                itemId: 'pizza_all_meat',
                modifiers: [
                  { modifierId: 'sausage', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
                ],
              },
              { portion: 'T2', itemId: 'pizza_hawaiian', modifiers: [] },
              {
                portion: 'T3',
                itemId: 'pizza_cheese',
                modifiers: [
                  { modifierId: 'mushroom', action: 'ADD', portion: 'WHOLE', quantity: 1 },
                ],
              },
            ],
          },
        },
      ],
      lines: [
        priced('c1', { id: CHEESE.id, name: '⅓ All Meat / ⅓ Hawaiian / ⅓ Cheese' }, MEDIUM, 1, [
          base$('⅓ All Meat / ⅓ Hawaiian / ⅓ Cheese', 2679),
          {
            kind: 'MODIFIER',
            label: 'Mushroom (third)',
            cents: 125,
            modifierId: 'mushroom',
            portion: 'T3',
            action: 'ADD',
          },
          {
            kind: 'MODIFIER',
            label: 'No Sausage (third)',
            cents: 0,
            modifierId: 'sausage',
            portion: 'T1',
            action: 'REMOVE',
          },
        ]),
      ],
      taxCents: 273,
    });

    // Never counted: a cancelled dine-in order, a draft, another shop's order.
    const cancelled = combination('d1');
    await order({
      date: '2026-11-09',
      type: 'DINE_IN',
      status: 'CANCELLED',
      cart: [cancelled.cart],
      lines: [cancelled.line],
      taxCents: 334,
    });
    const draft = combination('e1');
    await order({
      date: null,
      status: 'DRAFT',
      cart: [draft.cart],
      lines: [draft.line],
      taxCents: 334,
    });
    const other = combination('f1');
    await order({
      date: '2026-11-09',
      loc: elsewhere,
      cart: [other.cart],
      lines: [other.line],
      taxCents: 334,
    });

    // The day before: a Large Cheese with pepperoni and bread sticks.
    await order({
      date: '2026-11-08',
      cart: [
        {
          lineId: 'p1',
          itemId: CHEESE.id,
          variantId: 'large',
          quantity: 1,
          modifiers: [{ modifierId: 'pepperoni', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
        },
      ],
      lines: [
        priced('p1', CHEESE, LARGE, 1, [
          base$('Cheese Pizza', 2189),
          {
            kind: 'MODIFIER',
            label: 'Pepperoni',
            cents: 310,
            modifierId: 'pepperoni',
            portion: 'WHOLE',
            action: 'ADD',
          },
        ]),
      ],
      taxCents: 244,
    });
    await order({
      date: '2026-11-08',
      cart: [{ lineId: 'q1', itemId: STICKS.id, variantId: 'regular', quantity: 1, modifiers: [] }],
      lines: [priced('q1', STICKS, REGULAR, 1, [base$('Bread Sticks', 849)])],
      taxCents: 83,
    });

    // Wave 16 (w53): the Large renamed "Big" between Wednesday and Thursday; same size id.
    for (const [date, name] of [
      ['2026-11-11', 'Large'],
      ['2026-11-12', 'Big'],
    ] as const) {
      const lineId = `r${date}`;
      await order({
        date,
        cart: [{ lineId, itemId: COMBINATION.id, variantId: 'large', quantity: 1, modifiers: [] }],
        lines: [
          priced(lineId, COMBINATION, { id: 'large', name }, 1, [base$('Combination', 3429)]),
        ],
        taxCents: 334,
      });
    }
  });
  afterAll(async () => {
    await db.destroy();
  });

  const monday = { from: '2026-11-09', to: '2026-11-09' };
  const report = async (range = monday): Promise<SummaryReport> =>
    SummaryReportSchema.parse(await store.report(location, range, clock.now()));

  it("the day's sales against the day before, counted as the sales report counts", async () => {
    const r = await report();
    // Gross 74.78 + 8.49 + 34.29 + 4.99 + 28.04 = 150.59; net 150.59 − 3.00 = 147.59.
    expect(r.totals).toEqual({
      orders: 3,
      grossCents: 15059,
      discountCents: 300,
      netCents: 14759,
      taxCents: 1439,
      feeCents: 300,
      totalCents: 16498,
      // Wave R1: no refund was given on Monday.
      refundCount: 0,
      refundCents: 0,
      netAfterRefundsCents: 14759,
    });
    const sales = await new SalesReportStore(db).report(location, monday, clock.now());
    expect(r.totals).toEqual(sales.totals);
    expect(r.previous).toEqual({ from: '2026-11-08', to: '2026-11-08' });
    expect(r.hadPreviousSales).toBe(true);
    // Sunday: 2 orders, gross = net 24.99 + 8.49 = 33.48, tax 3.27, 2 items.
    expect(r.figures).toEqual({
      // 11411 / 3348 = 3.40824… → 34083 bps.
      netCents: { now: 14759, before: 3348, change: 11411, changeBps: 34083 },
      grossCents: { now: 15059, before: 3348, change: 11711, changeBps: 34979 },
      discountCents: { now: 300, before: 0, change: 300, changeBps: null },
      taxCents: { now: 1439, before: 327, change: 1112, changeBps: 34006 },
      deliveryFeeCents: { now: 300, before: 0, change: 300, changeBps: null },
      orders: { now: 3, before: 2, change: 1, changeBps: 5000 },
      // 147.59 / 3 = 49.196… → 49.20; 33.48 / 2 = 16.74. 32.46 / 16.74 = 1.93907 → 19391.
      averageTicketCents: { now: 4920, before: 1674, change: 3246, changeBps: 19391 },
      // 6 items over 3 orders, 2 over 2.
      itemsPerOrderHundredths: { now: 200, before: 100, change: 100, changeBps: 10_000 },
      // Wave R1: no refunds either day, so net after refunds is the net.
      refundCents: { now: 0, before: 0, change: 0, changeBps: null },
      refundCount: { now: 0, before: 0, change: 0, changeBps: null },
      netAfterRefundsCents: { now: 14759, before: 3348, change: 11411, changeBps: 34083 },
    });
  });

  it('sales by channel and by order type, every one listed, adding up to the net', async () => {
    const r = await report();
    expect(r.channels).toEqual([
      { channel: 'COUNTER', orders: 1, netCents: 8027, shareBps: 5439, averageCents: 8027 },
      { channel: 'PHONE', orders: 1, netCents: 3928, shareBps: 2661, averageCents: 3928 },
      { channel: 'WEB', orders: 1, netCents: 2804, shareBps: 1900, averageCents: 2804 },
      { channel: 'AI_PHONE', orders: 0, netCents: 0, shareBps: 0, averageCents: 0 },
    ]);
    expect(r.orderTypes).toEqual([
      // 108.31 / 2 = 54.155 → 54.16 (half up).
      { fulfillmentType: 'PICKUP', orders: 2, netCents: 10831, shareBps: 7339, averageCents: 5416 },
      {
        fulfillmentType: 'DELIVERY',
        orders: 1,
        netCents: 3928,
        shareBps: 2661,
        averageCents: 3928,
      },
      { fulfillmentType: 'DINE_IN', orders: 0, netCents: 0, shareBps: 0, averageCents: 0 },
    ]);
    const sum = (rows: { orders: number; netCents: number }[]) => [
      rows.reduce((s, c) => s + c.orders, 0),
      rows.reduce((s, c) => s + c.netCents, 0),
    ];
    expect(sum(r.channels)).toEqual([r.totals.orders, r.totals.netCents]);
    expect(sum(r.orderTypes)).toEqual([r.totals.orders, r.totals.netCents]);
  });

  it('menu mix by menu group: units and net with their shares, adding up to the product mix', async () => {
    const r = await report();
    // RPT-S1's order-type and size split are held in report-selbysoft.test.ts.
    expect(r.groups.map(({ averagePriceCents: _p, byType: _t, sizes: _s, ...g }) => g)).toEqual([
      // 2 Combinations, 74.78 − 3.00.
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        units: 2,
        unitShareBps: 3333,
        netCents: 7178,
        shareBps: 4863,
      },
      // The split pizzas are their line's item, Cheese Pizza: 34.29 + 28.04.
      {
        categoryId: 'pizza',
        name: 'Build Your Own Pizza',
        units: 2,
        unitShareBps: 3333,
        netCents: 6233,
        shareBps: 4223,
      },
      {
        categoryId: 'appetizers',
        name: 'Appetizers',
        units: 1,
        unitShareBps: 1667,
        netCents: 849,
        shareBps: 575,
      },
      {
        categoryId: 'drinks',
        name: 'Beverages',
        units: 1,
        unitShareBps: 1667,
        netCents: 499,
        shareBps: 338,
      },
    ]);
    const sales = await new SalesReportStore(db).report(location, monday, clock.now());
    const mix = sales.productMix;
    expect(r.groups.reduce((s, g) => s + g.netCents, 0)).toBe(
      mix.reduce((s, p) => s + p.netCents, 0),
    );
    expect(r.groups.reduce((s, g) => s + g.units, 0)).toBe(mix.reduce((s, p) => s + p.quantity, 0));
  });

  it('by pizza: a half counts half, a third a third, the net shared out the same way', async () => {
    const r = await report();
    expect(r.specialties).toEqual([
      // 2 whole (24) + the left half (6) = 2.5 pizzas; 71.78 + half of 34.29 rounded up 17.15.
      {
        itemId: 'pizza_combination',
        name: 'Combination',
        specialty: true,
        unitsTwelfths: 30,
        unitShareBps: 6250,
        netCents: 8893,
        shareBps: 6631,
        sizes: [{ variantId: 'large', name: 'Large', unitsTwelfths: 30, netCents: 8893 }],
      },
      // The right half (6, 17.14) and a third of the Medium (4, 28.04 / 3 → 9.35).
      {
        itemId: 'pizza_hawaiian',
        name: 'Hawaiian',
        specialty: true,
        unitsTwelfths: 10,
        unitShareBps: 2083,
        netCents: 2649,
        shareBps: 1975,
        sizes: [
          { variantId: 'large', name: 'Large', unitsTwelfths: 6, netCents: 1714 },
          { variantId: 'medium', name: 'Medium', unitsTwelfths: 4, netCents: 935 },
        ],
      },
      {
        itemId: 'pizza_all_meat',
        name: 'All Meat Combo',
        specialty: true,
        unitsTwelfths: 4,
        unitShareBps: 833,
        netCents: 935,
        shareBps: 697,
        sizes: [{ variantId: 'medium', name: 'Medium', unitsTwelfths: 4, netCents: 935 }],
      },
      // Build your own: the cheese third, which takes the third that gets no leftover cent.
      {
        itemId: 'pizza_cheese',
        name: 'Cheese Pizza',
        specialty: false,
        unitsTwelfths: 4,
        unitShareBps: 833,
        netCents: 934,
        shareBps: 696,
        sizes: [{ variantId: 'medium', name: 'Medium', unitsTwelfths: 4, netCents: 934 }],
      },
    ]);
    // Reconciles with the product mix: every pizza line's net, and 12 twelfths a pizza.
    const sales = await new SalesReportStore(db).report(location, monday, clock.now());
    const pizzas = sales.productMix.filter((p) => p.itemId.startsWith('pizza_'));
    expect(r.specialties.reduce((s, p) => s + p.netCents, 0)).toBe(
      pizzas.reduce((s, p) => s + p.netCents, 0),
    );
    expect(r.specialties.reduce((s, p) => s + p.unitsTwelfths, 0)).toBe(
      12 * pizzas.reduce((s, p) => s + p.quantity, 0),
    );
    for (const p of r.specialties)
      expect(p.sizes.reduce((s, z) => s + z.netCents, 0)).toBe(p.netCents);
  });

  it('by ingredient: every topping, recipe against added, extra, light and removed', async () => {
    const r = await report();
    const row = (
      modifierId: string,
      name: string,
      recipe: number,
      added: number,
      more: { extra?: number; light?: number; removed?: number } = {},
    ) => ({
      modifierId,
      name,
      timesTwelfths: recipe + added,
      recipeTwelfths: recipe,
      addedTwelfths: added,
      extraTwelfths: more.extra ?? 0,
      lightTwelfths: more.light ?? 0,
      removedTwelfths: more.removed ?? 0,
    });
    // RPT-S2's dollars and group and size breakdown are held in report-selbysoft.test.ts.
    expect(r.ingredients.map(({ chargedCents: _c, groups: _g, ...i }) => i)).toEqual([
      // Recipe: 2 Combinations (24), the Combination half (6), the All Meat third (4).
      row('linguica', 'Linguica', 34, 0),
      // Combinations and the half; the mushroom the customer put on the cheese third.
      row('mushroom', 'Mushroom', 30, 4),
      // Extra pepperoni on both Combinations is the customer's (24), not two pepperonis.
      row('pepperoni', 'Pepperoni', 10, 24, { extra: 24 }),
      row('salami', 'Salami', 34, 0),
      row('bell_pepper', 'Bell Pepper', 30, 0),
      row('black_olives', 'Black Olives', 30, 0),
      // Taken off the All Meat third: 1/3 removed, and that third not counted.
      row('sausage', 'Sausage', 30, 0, { removed: 4 }),
      row('ham', 'Ham', 10, 0),
      // Light on the Hawaiian half is the customer's; the Hawaiian third keeps its recipe.
      row('pineapple', 'Pineapple', 4, 6, { light: 6 }),
      // "No onion" on both Combinations: 2 removed; only the Combination half has it.
      row('white_onion', 'White Onion', 6, 0, { removed: 24 }),
    ]);
  });

  it('counts each topping as the trend report does', async () => {
    const r = await report();
    const trend = await new TrendReportStore(db).report(location, monday, clock.now());
    expect(r.ingredients.length).toBeLessThanOrEqual(20);
    const hundredths = (twelfths: number) => Math.round((twelfths * 100) / 12);
    expect(
      r.ingredients
        .filter((i) => i.timesTwelfths > 0)
        .map((i) => [i.modifierId, hundredths(i.timesTwelfths), hundredths(i.recipeTwelfths)])
        .sort(),
    ).toEqual(
      trend.toppings.map((t) => [t.modifierId, t.timesHundredths, t.includedHundredths]).sort(),
    );
  });

  it('by item: the product mix with each share of units', async () => {
    const r = await report();
    const sales = await new SalesReportStore(db).report(location, monday, clock.now());
    expect(r.items.map(({ unitShareBps: _, ...p }) => p)).toEqual(sales.productMix);
    expect(r.items.map((i) => [i.itemName, i.quantity, i.netCents, i.unitShareBps])).toEqual([
      ['Combination', 2, 7178, 3333],
      ['½ Combination / ½ Hawaiian', 1, 3429, 1667],
      ['⅓ All Meat / ⅓ Hawaiian / ⅓ Cheese', 1, 2804, 1667],
      ['Bread Sticks', 1, 849, 1667],
      ['2 Liter Soda', 1, 499, 1667],
    ]);
  });

  it('says when there is nothing earlier to compare with', async () => {
    const r = await report({ from: '2026-11-08', to: '2026-11-09' });
    expect(r.previous).toEqual({ from: '2026-11-06', to: '2026-11-07' });
    expect(r.hadPreviousSales).toBe(false);
    expect(r.figures.orders).toEqual({ now: 5, before: 0, change: 5, changeBps: null });
    // 5 orders: 147.59 + 33.48 = 181.07 → 36.214 → 36.21; 8 items → 1.60 an order.
    expect(r.figures.averageTicketCents.now).toBe(3621);
    expect(r.figures.itemsPerOrderHundredths.now).toBe(160);
  });

  it('is empty, with zero figures and every channel at zero, for dates without orders', async () => {
    const r = await report({ from: '2026-10-01', to: '2026-10-01' });
    expect(r.totals.orders).toBe(0);
    expect(r.hadPreviousSales).toBe(false);
    for (const f of Object.values(r.figures))
      expect(f).toEqual({ now: 0, before: 0, change: 0, changeBps: null });
    expect(r.channels.map((c) => [c.channel, c.orders])).toEqual([
      ['COUNTER', 0],
      ['PHONE', 0],
      ['AI_PHONE', 0],
      ['WEB', 0],
    ]);
    expect(r.orderTypes.map((c) => c.fulfillmentType)).toEqual(['PICKUP', 'DELIVERY', 'DINE_IN']);
    expect([r.groups, r.specialties, r.ingredients, r.items]).toEqual([[], [], [], []]);
  });

  it('keeps a renamed size as one row, by its id, under its newest name (w53)', async () => {
    const r = await report({ from: '2026-11-11', to: '2026-11-12' });
    expect(r.specialties.map((p) => [p.itemId, p.sizes])).toEqual([
      [
        'pizza_combination',
        [{ variantId: 'large', name: 'Big', unitsTwelfths: 24, netCents: 6858 }],
      ],
    ]);
  });

  it('leaves out another shop’s orders', async () => {
    const r = SummaryReportSchema.parse(await store.report(elsewhere, monday, clock.now()));
    expect(r.totals).toMatchObject({ orders: 1, netCents: 3429 });
    expect(r.specialties.map((s) => [s.itemId, s.unitsTwelfths])).toEqual([
      ['pizza_combination', 12],
    ]);
    expect(r.ingredients.find((i) => i.modifierId === 'salami')?.recipeTwelfths).toBe(12);
  });
});

describe('business summary: comparing and sharing out', () => {
  it('compares a figure with the one before, rounding the percent half away from zero', () => {
    expect(compareFigure(150, 100)).toEqual({ now: 150, before: 100, change: 50, changeBps: 5000 });
    expect(compareFigure(50, 200)).toEqual({
      now: 50,
      before: 200,
      change: -150,
      changeBps: -7500,
    });
    // −2 / 3 = −0.6667 → −6667; 1 / 3 → 3333.
    expect(compareFigure(1, 3).changeBps).toBe(-6667);
    expect(compareFigure(4, 3).changeBps).toBe(3333);
    // 1 / 8 = 0.125 exactly: 1250; 1 / 16000 = 0.625 bps → 1 (half up).
    expect(compareFigure(9, 8).changeBps).toBe(1250);
    expect(compareFigure(16_001, 16_000).changeBps).toBe(1);
    expect(compareFigure(7, 0)).toEqual({ now: 7, before: 0, change: 7, changeBps: null });
    expect(compareFigure(0, 0).changeBps).toBeNull();
  });

  it('shares an amount out by weights to the cent, a leftover cent to the larger remainder first', () => {
    expect(splitByWeights(3429, [6, 6])).toEqual([1715, 1714]);
    expect(splitByWeights(2804, [4, 4, 4])).toEqual([935, 935, 934]);
    expect(splitByWeights(1000, [3, 3, 3, 3])).toEqual([250, 250, 250, 250]);
    // 10 by 3, 3, 6: 2.5, 2.5, 5 → the first half-cent tie takes the cent.
    expect(splitByWeights(10, [3, 3, 6])).toEqual([3, 2, 5]);
    // 100 by 4, 8: 33.33, 66.67 → the larger remainder (the second) takes the cent.
    expect(splitByWeights(100, [4, 8])).toEqual([33, 67]);
    expect(splitByWeights(-7, [6, 6])).toEqual([-4, -3]);
    expect(splitByWeights(0, [6, 6])).toEqual([0, 0]);
    expect(splitByWeights(5, [12])).toEqual([5]);
  });
});
