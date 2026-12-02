import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MenuDocumentSchema,
  buildRecipeTable,
  type CartLine,
  type OrderCustomer,
  type OrderEventBody,
  type OrderSnapshot,
  type PricedLine,
  type QuoteOk,
  type RecipePortionRow,
  type RecipeTable,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { textPreview, type TicketDocument } from '@cassidys/printing';
import {
  cassidysMenu,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OrderStore } from '../src/orders/store';
import { applyHardwareConfig } from '../src/production/hardware-config';
import { itemKitchenAmounts, loadRecipePortions } from '../src/production/recipe-portions';
import { SANDWICH_EXTRA_MEAT } from '../src/production/recipe-names';
import { SANDWICH_ADD_ON_IDS } from '../src/menu/menu-update';

/**
 * V-4 (owner, 2026-11-23, observations 9, 12 and 13): recipe amounts for sandwiches, garlic
 * twists, bread sticks and garlic bread; none for salads; never a made-up amount. Expected
 * values worked out by hand from docs/discovery/recipe-database-2026-11-11.csv and the keys the
 * loader stores for it (recipe-names.ts).
 */
const menu = MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
type Mod = CartLine['modifiers'][number];
const add = (modifierId: string): Mod => ({
  modifierId,
  action: 'ADD',
  portion: 'WHOLE',
  quantity: 1,
});
const remove = (modifierId: string): Mod => ({
  modifierId,
  action: 'REMOVE',
  portion: 'WHOLE',
  quantity: 1,
});
type KitchenMod = PricedLine['kitchen']['modifiers'][number];
const km = (label: string, action: KitchenMod['action'] = 'ADD'): KitchenMod => ({
  label,
  portion: 'WHOLE',
  action,
});
const rows = (recipeKey: string, sizeKey: string, list: [string, number][]): RecipePortionRow[] =>
  list.map(([ingredientKey, milliOunces], position) => ({
    recipeKey,
    ingredientKey,
    sizeKey,
    position,
    milliOunces,
  }));
/** A meat sandwich as the loader stores it from the owner's file today. */
const sandwichRows = (key: string, meats: [string, number][]) =>
  rows(key, 'regular', [
    ...meats,
    ['sw_mayo', 1000],
    ['sw_mustard', 1000],
    ['American', 1000],
    ['Bread', 1000],
    ['tomatoes', 1000],
    ['Iceberg Lettuce', 1150],
    ['Pickle', 1000],
    ['side_chips', 1000],
  ]);
const table = buildRecipeTable([
  ...sandwichRows('sandwich_combo', [
    ['sw_add_turkey', 1500],
    ['ham', 1500],
    ['salami', 1000],
  ]),
  ...sandwichRows('sandwich_turkey', [['sw_add_turkey', 4000]]),
  ...rows('garlic_twists', 'large', [
    ['creamy_sauce', 4750],
    ['garlic', 375],
    ['Parmesan', 1500],
    ['Dough', 18000],
    ['Cheese', 6000],
  ]),
  ...rows('breadsticks', 'regular', [
    ['Dough', 16000],
    ['Cheese', 5000],
    ['Garlic Spread', 4000],
  ]),
  ...rows('garlic_bread', 'regular', [
    ['Bread', 1000],
    ['Garlic Spread', 3000],
  ]),
  ...rows('salad', 'regular', [
    ['Iceberg Lettuce', 3000],
    ['Red Cabbage', 5000],
  ]),
  // A build-your-own amount at the sandwiches' size: never borrowed for a sandwich add-on.
  ...rows('byo', 'regular', [['pepperoni', 9999]]),
  ...rows('byo', 'xlarge', [['Cheese', 15000]]),
]);
const amounts = (
  itemId: string,
  modifiers: Mod[],
  kitchenModifiers: KitchenMod[],
  sizeKey = 'regular',
  t: RecipeTable = table,
) =>
  itemKitchenAmounts({
    menu,
    table: t,
    line: { itemId, modifiers },
    sizeKey,
    kitchenModifiers,
  });
const recipeOf = (a: ReturnType<typeof amounts>) =>
  a?.recipe.map((r) => `${r.label} ${String(r.milliOunces)}`);

const TONIGHT_CART: Mod[] = [
  add('sw_swiss'),
  add('side_salad'),
  add('ranch_dressing'),
  remove('sw_lettuce'),
  remove('sw_tomato'),
];
const TONIGHT_KITCHEN: KitchenMod[] = [
  km('Swiss cheese'),
  km('Side green salad'),
  km('Ranch'),
  km('NO LETTUCE', 'REMOVE'),
  km('NO TOMATO', 'REMOVE'),
];

describe('recipe amounts for items that are not pizzas (V-4)', () => {
  it("tonight's Combo Sandwich: no lettuce, tomato, American or chips; Swiss, salad, ranch with none", () => {
    const a = amounts('sandwich_combo', TONIGHT_CART, TONIGHT_KITCHEN);
    expect(recipeOf(a)).toEqual([
      'Turkey 1500',
      'Ham 1500',
      'Salami 1000',
      'Mayo 1000',
      'Mustard 1000',
      'Bread 1000',
      'Pickle 1000',
    ]);
    expect(a?.modifiers).toEqual([null, null, null, null, null]);
    expect(a?.sections).toBeUndefined();
  });

  it('American and chips print their own amounts on the pick; lettuce and tomato stay', () => {
    const a = amounts(
      'sandwich_combo',
      [add('sw_american'), add('side_chips')],
      [km('American cheese'), km('Chips')],
    );
    expect(recipeOf(a)).toEqual([
      'Turkey 1500',
      'Ham 1500',
      'Salami 1000',
      'Mayo 1000',
      'Mustard 1000',
      'Bread 1000',
      'Tomatoes 1000',
      'Iceberg Lettuce 1150',
      'Pickle 1000',
    ]);
    expect(a?.modifiers).toEqual([1000, 1000]);
    // The same once the file is loaded again (American then stored as the menu's pick).
    const reloaded = buildRecipeTable(
      sandwichRows('sandwich_combo', [['ham', 1500]]).map((r) =>
        r.ingredientKey === 'American' ? { ...r, ingredientKey: 'sw_american' } : r,
      ),
    );
    expect(
      amounts('sandwich_combo', [add('sw_american')], [km('American cheese')], 'regular', reloaded)
        ?.modifiers,
    ).toEqual([1000]);
  });

  it("an add takes the item's own amount, else none: never the build-your-own one", () => {
    const a = amounts(
      'sandwich_turkey',
      [
        add('sw_american'),
        add('side_chips'),
        add('sw_add_turkey'),
        add('sw_add_pepperoni'),
        remove('sw_mayo'),
      ],
      [
        km('American cheese'),
        km('Chips'),
        km('ADD TURKEY'),
        km('ADD PEPPERONI'),
        km('NO MAYO', 'REMOVE'),
      ],
    );
    expect(recipeOf(a)).toEqual([
      'Turkey 4000',
      'Mustard 1000',
      'Bread 1000',
      'Tomatoes 1000',
      'Iceberg Lettuce 1150',
      'Pickle 1000',
    ]);
    // Wave 20, owner note 10 (D-10): "extra meat on the sandwich should be 1.5 oz not another
    // 4 oz". Every meat add-on is 1.5 oz, whatever the sandwich's own row says.
    expect(a?.modifiers).toEqual([1000, 1000, 1500, 1500, null]);
    expect(amounts('sandwich_combo', [add('sw_add_ham')], [km('ADD HAM')])?.modifiers).toEqual([
      1500,
    ]);
  });

  it('Salami Sandwich with ADD SALAMI: the added salami is 1.5 oz, the recipe keeps its 4 oz', () => {
    const salami = buildRecipeTable(sandwichRows('sandwich_salami', [['salami', 4000]]));
    const a = amounts(
      'sandwich_salami',
      [add('sw_add_salami')],
      [km('ADD SALAMI')],
      'regular',
      salami,
    );
    expect(recipeOf(a)?.[0]).toBe('Salami 4000');
    expect(a?.modifiers).toEqual([1500]);
    expect(a?.unweighed).toBeUndefined();
    // The five add-ons, each 1.5 oz, on a sandwich with no row for any of them.
    const five = ['pastrami', 'salami', 'ham', 'turkey', 'pepperoni'];
    const all = amounts(
      'sandwich_salami',
      five.map((m) => add(`sw_add_${m}`)),
      five.map((m) => km(`ADD ${m.toUpperCase()}`)),
      'regular',
      buildRecipeTable(sandwichRows('sandwich_salami', [])),
    );
    expect(all?.modifiers).toEqual([1500, 1500, 1500, 1500, 1500]);
  });

  it('the 1.5 oz list is exactly the menu’s sandwich meat add-ons', () => {
    expect([...SANDWICH_EXTRA_MEAT.modifierIds].sort()).toEqual([...SANDWICH_ADD_ON_IDS].sort());
    expect(SANDWICH_EXTRA_MEAT.milliOunces).toBe(1500);
  });

  it('a pick or add with no row is never marked as a missing weight (no "?" beside Swiss or a salad)', () => {
    const a = amounts('sandwich_combo', TONIGHT_CART, TONIGHT_KITCHEN);
    expect(a?.unweighed).toBeUndefined();
  });

  it('garlic twists, bread sticks and garlic bread', () => {
    expect(recipeOf(amounts('garlic_twists', [], [], 'large'))).toEqual([
      'Creamy sauce 4750',
      'GARLIC 375',
      'Parmesan 1500',
      'Dough 18000',
      'Cheese 6000',
    ]);
    // Twists are sold Large and Small; a size with no rows prints as before.
    expect(amounts('garlic_twists', [], [], 'small')).toBeUndefined();
    expect(recipeOf(amounts('breadsticks', [], []))).toEqual([
      'Dough 16000',
      'Cheese 5000',
      'Garlic Spread 4000',
    ]);
    const bread = amounts('garlic_bread', [add('bread_add_cheese')], [km('Add cheese')]);
    expect(recipeOf(bread)).toEqual(['Bread 1000', 'Garlic Spread 3000']);
    expect(bread?.modifiers).toEqual([null]);
  });

  it('no amounts for a salad, an item with no recipe, a pizza, or a table that fails', () => {
    expect(amounts('salad', [add('ranch_dressing')], [km('Ranch')])).toBeUndefined();
    expect(amounts('wings_10', [], [km('Regular (sauced)')])).toBeUndefined();
    expect(amounts('pizza_cheese', [], [], 'xlarge')).toBeUndefined();
    expect(amounts('not_on_the_menu', [], [])).toBeUndefined();
    expect(amounts('sandwich_combo', [], [], 'regular', buildRecipeTable([]))).toBeUndefined();
    const broken: RecipeTable = {
      size: 1,
      amount: () => {
        throw new Error('broken');
      },
      ingredients: () => {
        throw new Error('broken');
      },
    };
    expect(amounts('sandwich_combo', TONIGHT_CART, TONIGHT_KITCHEN, 'regular', broken)).toBe(
      undefined,
    );
  });
});

const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: V-4 kitchen recipe routing skipped');
describe.skipIf(!base)("tonight's order through the hub with the owner's recipes (V-4)", () => {
  let db: Db, store: OrderStore;
  // 2026-11-23 22:12 in Watsonville.
  const clock = fakeClock('2026-11-24T06:12:00Z');
  const loc = systemIdGen.next(),
    menuId = systemIdGen.next(),
    customerId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  let displayNumber = 2;
  const priced = (
    lineId: string,
    itemId: string,
    name: string,
    cents: number,
    sizeKey: string,
    modifiers: KitchenMod[] = [],
    quantity = 1,
  ): PricedLine => ({
    lineId,
    itemId,
    itemName: name,
    variantId: sizeKey,
    variantName: sizeKey,
    sizeKey,
    quantity,
    taxCategoryId: 'prepared_food',
    components: [],
    unitCents: cents,
    extendedCents: cents * quantity,
    discountCents: 0,
    taxableCents: cents * quantity,
    toppingCount: 0,
    kitchen: { name, modifiers },
  });
  const cartLine = (
    lineId: string,
    itemId: string,
    variantId: string,
    modifiers: Mod[] = [],
    quantity = 1,
  ): CartLine => ({ lineId, itemId, variantId, quantity, modifiers });
  const customer: OrderCustomer = {
    customerId,
    customerVersion: 1,
    name: 'Pat Delivery',
    phone: { id: systemIdGen.next(), label: '', number: '+18315550111', primary: true },
    address: {
      id: systemIdGen.next(),
      label: '',
      line1: '5 Elm St',
      line2: '',
      city: 'Watsonville',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
      instructions: '',
      primary: true,
    },
    flags: [],
  };
  const change = (
    s: OrderSnapshot,
    events: OrderEventBody[],
    updates: Partial<OrderSnapshot> = {},
  ) =>
    store.revise(s.id, s.revision, {
      snapshot: { ...s, ...updates, revision: s.revision + 1 },
      events,
      actor,
      occurredAt: clock.now(),
    });
  async function fire(lines: PricedLine[], cart: CartLine[]): Promise<OrderSnapshot> {
    const subtotal = lines.reduce((n, l) => n + l.extendedCents, 0);
    const quote: QuoteOk = {
      ok: true,
      menuVersionId: menuId,
      lines,
      adjustments: [],
      fees: [{ kind: 'DELIVERY', label: 'Delivery', cents: 300, taxable: false }],
      taxes: [
        { taxCategoryId: 'prepared_food', rateBps: 975, taxableCents: subtotal, taxCents: 59 },
      ],
      subtotalCents: subtotal,
      discountCents: 0,
      feeCents: 300,
      taxCents: 59,
      totalCents: subtotal + 359,
      explanation: [],
      complimentary: [],
      suggestions: [],
      warnings: [],
    };
    const s: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId: loc,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: cart, couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: clock.nowIso(),
      submittedAt: null,
      quote,
      customer,
      createdBy: actor,
      createdAt: clock.nowIso(),
      updatedAt: clock.nowIso(),
    };
    const drafted = await store.create({
      snapshot: s,
      events: [
        { type: 'OrderDrafted', channel: s.channel, fulfillment: s.fulfillment, cart: s.cart },
      ],
      actor,
      occurredAt: clock.now(),
    });
    const accepted = await change(drafted, [{ type: 'OrderSubmitted' }], {
      fulfillmentStatus: 'ACCEPTED',
      displayNumber: displayNumber++,
      businessDate: '2026-11-23',
      submittedAt: clock.nowIso(),
    });
    return change(accepted, [{ type: 'OrderFired' }], { fulfillmentStatus: 'IN_PRODUCTION' });
  }
  async function paper(orderId: string): Promise<Record<string, string>> {
    const found = await db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .innerJoin('kitchen_stations as s', 's.id', 't.station_id')
      .select(['s.name', 'j.document'])
      .where('t.order_id', '=', orderId)
      .execute();
    return Object.fromEntries(
      found.map((r) => [r.name, textPreview(r.document as TicketDocument)]),
    );
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_kitchen_items'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'v4',
        name: "Cassidy's Pizza",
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
        location_id: loc,
        kind: 'TERMINAL',
        name: 'Front terminal',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    await db
      .insertInto('customers')
      .values({ id: customerId, location_id: loc, name: customer.name })
      .execute();
    const published = cassidysMenu(loc);
    await db
      .insertInto('menu_versions')
      .values({
        id: menuId,
        location_id: loc,
        version: 1,
        document: JSON.stringify(published),
        checksum: 'test',
        published_by: null,
        notes: null,
      })
      .execute();
    const file = new URL('../../../docs/discovery/recipe-database-2026-11-11.csv', import.meta.url);
    await loadRecipePortions(db, {
      locationId: loc,
      csv: readFileSync(file, 'utf8'),
      menu: MenuDocumentSchema.parse(published),
    });
    const printer = (name: string, host: string) => ({
      name,
      profile: 'escpos' as const,
      transport: 'TCP' as const,
      host,
      columns: 42,
    });
    const category = (id: string) => ({ type: 'CATEGORY' as const, id });
    await applyHardwareConfig(db, {
      locationId: loc,
      config: {
        printers: [
          printer('Appetizers printer', '192.0.2.71'),
          printer('Make printer', '192.0.2.72'),
          printer('Drivers printer', '192.0.2.73'),
        ],
        stations: [
          {
            name: 'Appetizers',
            mode: 'PAPER',
            printer: 'Appetizers printer',
            routes: [category('appetizers'), category('sandwiches')],
          },
          {
            name: 'Make line',
            mode: 'PAPER',
            printer: 'Make printer',
            routes: [category('pizza'), category('specialty_pizza')],
          },
          { name: 'Drivers', mode: 'PAPER', printer: 'Drivers printer', routes: [] },
        ],
      },
      ids: systemIdGen,
      now: clock.now(),
    });
    store = new OrderStore(db, clock, systemIdGen, { requireKitchenStation: true });
  });
  afterAll(async () => {
    await db.destroy();
  });

  const MONEY = ['$', '16.99', '9.89', '34.09', 'Subtotal', 'Tax', 'TOTAL', 'COLLECT'];

  it('the Appetizers ticket prints the sandwich recipe; the pizza, the driver and no prices as before', async () => {
    const s = await fire(
      [
        priced('wings', 'wings_10', 'Buffalo Wings, 10 pc', 1699, 'regular', [
          km('Regular (sauced)'),
        ]),
        priced('sandwich', 'sandwich_combo', 'Combo Sandwich', 989, 'regular', TONIGHT_KITCHEN),
        priced('pizza', 'pizza_combination', 'Extra Large Combination', 3409, 'xlarge'),
      ],
      [
        cartLine('wings', 'wings_10', 'regular'),
        cartLine('sandwich', 'sandwich_combo', 'regular', TONIGHT_CART),
        cartLine('pizza', 'pizza_combination', 'xlarge'),
      ],
    );
    const printed = await paper(s.id);
    expect(printed['Appetizers']?.split('\n')).toEqual([
      'DELIVERY #2',
      'Appetizers',
      'SENT 22:12',
      '1x Buffalo Wings, 10 pc',
      '  Regular (sauced)',
      '1x Combo Sandwich',
      '    1.50 TURKEY',
      '    1.50 HAM',
      '    1.00 SALAMI',
      '    1.00 MAYO',
      '    1.00 MUSTARD',
      '    1.00 BREAD',
      '    1.00 PICKLE',
      '         SWISS CHEESE',
      '         SIDE GREEN SALAD',
      '         RANCH',
      '         NO LETTUCE',
      '         NO TOMATO',
    ]);
    const pizza = printed['Make line']?.split('\n') ?? [];
    expect(pizza.slice(3, 7)).toEqual([
      '1x Extra Large Combination',
      '   15.00 CHEESE',
      '    1.75 PEPPERONI',
      '    3.00 SAUSAGE',
    ]);
    for (const station of ['Appetizers', 'Make line'])
      for (const money of MONEY) expect(printed[station]).not.toContain(money);
    // The driver's receipt: the same items, no WHOLE, no amounts; its prices as before.
    const driver = printed['Drivers'] ?? '';
    expect(driver).toContain('\n  Swiss cheese\n  Side green salad\n  Ranch\n  NO LETTUCE\n');
    expect(driver).toContain('\n  Regular (sauced)\n');
    expect(driver).not.toContain('WHOLE');
    expect(driver).not.toContain('TURKEY');
    expect(driver).toContain('$16.99');
  });

  it('twists, bread sticks and garlic bread; 2x prints the recipe for one; a salad gets none', async () => {
    const s = await fire(
      [
        priced('twists', 'garlic_twists', 'Large Garlic Twists', 899, 'large', [], 2),
        priced('sticks', 'breadsticks', 'Bread Sticks', 849, 'regular'),
        priced('bread', 'garlic_bread', 'Garlic Bread', 499, 'regular', [km('Add cheese')]),
        priced('salad', 'salad', 'Salad', 979, 'regular', [km('Ranch')]),
      ],
      [
        cartLine('twists', 'garlic_twists', 'large', [], 2),
        cartLine('sticks', 'breadsticks', 'regular'),
        cartLine('bread', 'garlic_bread', 'regular', [add('bread_add_cheese')]),
        cartLine('salad', 'salad', 'regular', [add('ranch_dressing')]),
      ],
    );
    const printed = await paper(s.id);
    expect(printed['Appetizers']?.split('\n').slice(3)).toEqual([
      '2x Large Garlic Twists',
      '    4.75 CREAMY SAUCE',
      '     .40 GARLIC',
      '    1.50 PARMESAN',
      '    6.00 CHEESE',
      '1x Bread Sticks',
      '    5.00 CHEESE',
      '    4.00 GARLIC SPREAD',
      '1x Garlic Bread',
      '    1.00 BREAD',
      '    3.00 GARLIC SPREAD',
      '         ADD CHEESE',
    ]);
    // The salad is made up front (Q-78): on the driver's receipt, plain, with no amounts.
    const driver = printed['Drivers'] ?? '';
    expect(driver).toContain('\n  Ranch\n');
    expect(driver).not.toMatch(/CABBAGE|LETTUCE/i);
  });
});
