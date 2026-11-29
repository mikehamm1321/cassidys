import { describe, expect, it } from 'vitest';
import {
  MenuDocumentSchema,
  buildRecipeTable,
  type Cart,
  type CartLine,
  type PricedLine,
  type RecipePortionRow,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import {
  UsageTally,
  divideHalfUp,
  lineUsage,
  usageContext,
  usageVariance,
} from '../src/reports/usage';

/**
 * ADR-0020: theoretical usage by the kitchen ticket's rules, and the variance against what
 * ProfitPlus says was used. Cassidy's menu with a made-up recipe table (weights picked so each
 * figure is worked out by hand below, in thousandths of an ounce; "24ths" are 24ths of those).
 */
const menu = MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));
const rows = (recipeKey: string, sizeKey: string, list: [string, number][]): RecipePortionRow[] =>
  list.map(([ingredientKey, milliOunces], position) => ({
    recipeKey,
    ingredientKey,
    sizeKey,
    position,
    milliOunces,
  }));
const table = buildRecipeTable([
  ...rows('byo', 'large', [
    ['Dough', 20000],
    ['Pizza Sauce', 6000],
    ['Cheese', 8000],
    ['pepperoni', 4000],
    ['mushroom', 3000],
    ['bacon', 3000],
    ['ham', 3600],
  ]),
  ...rows('byo_pan', 'large', [['pepperoni', 4800]]),
  // Linguica is on the menu's Combination but not in this file: a missing weight.
  ...rows('pizza_combination', 'large', [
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
  ...rows('pizza_hawaiian', 'large', [
    ['Dough', 20000],
    ['Pizza Sauce', 6000],
    ['Cheese', 8000],
    ['ham', 4000],
    ['pineapple', 3000],
  ]),
  // As the loader stores a meat sandwich (recipe-names.ts): picks under their menu ids.
  ...rows('sandwich_turkey', 'regular', [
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
  // Rows for the salad are never used: salads print no amounts (owner, V-4).
  ...rows('salad', 'regular', [['Iceberg Lettuce', 5000]]),
]);
const ctx = usageContext(menu, table);

type Mod = CartLine['modifiers'][number];
const mod = (
  modifierId: string,
  action: Mod['action'] = 'ADD',
  portion: Mod['portion'] = 'WHOLE',
  extra: Partial<Mod> = {},
): Mod => ({ modifierId, action, portion, quantity: 1, ...extra });
type Km = PricedLine['kitchen']['modifiers'][number];
const km = (label: string, action: Km['action'] = 'ADD', portion: Km['portion'] = 'WHOLE'): Km => ({
  label,
  action,
  portion,
});
let n = 0;
function line(
  itemId: string,
  opts: {
    size?: string;
    quantity?: number;
    modifiers?: Mod[];
    sections?: CartLine['sections'];
    kitchen?: Km[];
  } = {},
): { cart: CartLine; priced: PricedLine } {
  const lineId = `l${String(++n)}`;
  const size = opts.size ?? 'large';
  const quantity = opts.quantity ?? 1;
  const name = menu.items.find((i) => i.id === itemId)?.name ?? itemId;
  return {
    cart: {
      lineId,
      itemId,
      variantId: size,
      quantity,
      modifiers: opts.modifiers ?? [],
      ...(opts.sections === undefined ? {} : { sections: opts.sections }),
    },
    priced: {
      lineId,
      itemId,
      itemName: name,
      variantId: size,
      variantName: size === 'large' ? 'Large' : size === 'regular' ? 'Regular' : size,
      sizeKey: size,
      quantity,
      taxCategoryId: 'prepared_food',
      components: [],
      unitCents: 0,
      extendedCents: 0,
      discountCents: 0,
      taxableCents: 0,
      toppingCount: 0,
      kitchen: { name, modifiers: opts.kitchen ?? [] },
    },
  };
}
/** One unit of the line, in whole milli-ounces (each figure below is exact). */
function milli(l: { cart: CartLine; priced: PricedLine }): Record<string, number> {
  const u = lineUsage(ctx, l.cart, l.priced);
  expect(u).toBeDefined();
  return Object.fromEntries(
    [...(u?.amounts ?? new Map<string, number>())].map(([k, v]) => [k, v / 24]),
  );
}
const COMBINATION_LARGE = {
  Dough: 20000,
  'Pizza Sauce': 6000,
  Cheese: 8000,
  salami: 1000,
  pepperoni: 1500,
  mushroom: 2000,
  bell_pepper: 1000,
  white_onion: 1000,
  black_olives: 500,
  sausage: 2000,
};

describe('theoretical usage of one line (the ticket’s rules)', () => {
  it('a whole Combination uses its own recipe; linguica has no weight', () => {
    const l = line('pizza_combination');
    expect(milli(l)).toEqual(COMBINATION_LARGE);
    expect(lineUsage(ctx, l.cart, l.priced)?.missing).toEqual(['linguica']);
  });

  it('a Cheese pizza: the base, a half topping at half, extra 1.5 times, light half', () => {
    const l = line('pizza_cheese', {
      modifiers: [mod('pepperoni', 'ADD', 'LEFT'), mod('mushroom', 'EXTRA'), mod('bacon', 'LIGHT')],
      kitchen: [
        km('Pepperoni', 'ADD', 'LEFT'),
        km('XTRA Mushroom', 'EXTRA'),
        km('LIGHT Bacon', 'LIGHT'),
      ],
    });
    // Base 20 / 6 / 8 oz. Pepperoni 4 oz ÷ 2 = 2; mushroom 3 × 1.5 = 4.5; bacon 3 × 0.5 = 1.5.
    expect(milli(l)).toEqual({
      Dough: 20000,
      'Pizza Sauce': 6000,
      Cheese: 8000,
      pepperoni: 2000,
      mushroom: 4500,
      bacon: 1500,
    });
  });

  it('half Combination, half Hawaiian: each recipe at half', () => {
    const l = line('pizza_cheese', {
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
          { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [] },
        ],
      },
    });
    expect(milli(l)).toEqual({
      Dough: 20000, // 10 + 10
      'Pizza Sauce': 6000,
      Cheese: 8000,
      salami: 500,
      pepperoni: 750,
      mushroom: 1000,
      bell_pepper: 500,
      white_onion: 500,
      black_olives: 250,
      sausage: 1000,
      ham: 2000, // 4 ÷ 2
      pineapple: 1500,
    });
  });

  it('three thirds of a Combination add up to one, exactly (the ticket rounds each third)', () => {
    const third = (portion: 'T1' | 'T2' | 'T3') => ({
      portion,
      itemId: 'pizza_combination',
      modifiers: [],
    });
    const l = line('pizza_cheese', {
      sections: { style: 'THIRDS', parts: [third('T1'), third('T2'), third('T3')] },
    });
    // Black olives: 0.5 oz ÷ 3 prints .167 three times (0.501); here 3 × 4,000 24ths = 500.
    const u = lineUsage(ctx, l.cart, l.priced);
    expect(u?.amounts.get('black_olives')).toBe(12000);
    expect(milli(l)).toEqual(COMBINATION_LARGE);
  });

  it('a third of a Hawaiian keeps its ham exact in 24ths, rounded only for display', () => {
    const l = line('pizza_cheese', {
      sections: {
        style: 'THIRDS',
        parts: [
          { portion: 'T1', itemId: 'pizza_combination', modifiers: [] },
          { portion: 'T2', itemId: 'pizza_hawaiian', modifiers: [] },
          { portion: 'T3', itemId: 'pizza_cheese', modifiers: [] },
        ],
      },
    });
    const u = lineUsage(ctx, l.cart, l.priced);
    // Ham 4 oz ÷ 3 = 1.3333 oz: 4,000 × 24 ÷ 3 = 32,000 24ths.
    expect(u?.amounts.get('ham')).toBe(32000);
    // Cheese 8 oz in each of the three recipes, a third each: 8 oz.
    expect(u?.amounts.get('Cheese')).toBe(8000 * 24);
    const tally = new UsageTally();
    tally.addOrder(cart([l]), [l.priced], ctx);
    expect(tally.usage().find((r) => r.ingredientKey === 'ham')).toEqual({
      ingredientKey: 'ham',
      name: 'Ham',
      theoreticalMilliOunces: 1333,
      theoretical24ths: 32000,
    });
  });

  it('a removed topping uses none; removed from one half, the other half keeps it', () => {
    const noMushroom = line('pizza_combination', {
      modifiers: [mod('mushroom', 'REMOVE')],
      kitchen: [km('NO Mushroom', 'REMOVE')],
    });
    const { mushroom: _gone, ...rest } = COMBINATION_LARGE;
    expect(milli(noMushroom)).toEqual(rest);
    const halfOnion = line('pizza_combination', {
      modifiers: [mod('white_onion', 'REMOVE', 'LEFT')],
      kitchen: [km('NO DICED ONION', 'REMOVE', 'LEFT')],
    });
    expect(milli(halfOnion)).toEqual({ ...COMBINATION_LARGE, white_onion: 500 });
  });

  it('extra of a recipe topping replaces its line: 1.5 times the pizza’s own amount', () => {
    const l = line('pizza_combination', {
      modifiers: [mod('pepperoni', 'EXTRA')],
      kitchen: [km('XTRA Pepperoni', 'EXTRA')],
    });
    // The Combination's pepperoni is 1.5 oz: 2.25 oz, not 1.5 + 2.25.
    expect(milli(l)).toEqual({ ...COMBINATION_LARGE, pepperoni: 2250 });
  });

  it('a pan pizza takes a topping from byo_pan, its base and other toppings from byo', () => {
    const l = line('pizza_cheese', {
      modifiers: [mod('crust_pan'), mod('pepperoni'), mod('mushroom')],
      kitchen: [km('PAN'), km('Pepperoni'), km('Mushroom')],
    });
    expect(milli(l)).toEqual({
      Dough: 20000,
      'Pizza Sauce': 6000,
      Cheese: 8000,
      pepperoni: 4800, // byo_pan
      mushroom: 3000, // no byo_pan row: byo
    });
    expect(lineUsage(ctx, l.cart, l.priced)?.missing).toEqual([]);
  });

  it('a topping with no weight for the size is listed, never guessed', () => {
    const l = line('pizza_cheese', {
      modifiers: [mod('jalapeno')],
      kitchen: [km('Jalapeño')],
    });
    const u = lineUsage(ctx, l.cart, l.priced);
    expect(u?.missing).toEqual(['jalapeno']);
    expect(u?.amounts.has('jalapeno')).toBe(false);
  });

  it('a Turkey Sandwich: its recipe, the picks, extra meat at 1.5 oz, no lettuce', () => {
    const l = line('sandwich_turkey', {
      size: 'regular',
      modifiers: [
        mod('sw_american'),
        mod('side_chips'),
        mod('sw_add_turkey'),
        mod('sw_lettuce', 'REMOVE'),
      ],
      kitchen: [km('American cheese'), km('Chips'), km('ADD TURKEY'), km('NO Lettuce', 'REMOVE')],
    });
    expect(milli(l)).toEqual({
      sw_add_turkey: 5500, // 4 oz in the recipe + 1.5 oz extra meat (SANDWICH_EXTRA_MEAT)
      sw_mayo: 1000,
      sw_mustard: 1000,
      Bread: 1000,
      tomatoes: 1000,
      Pickle: 1000,
      sw_american: 1000, // the pick's row
      side_chips: 1000,
      // Iceberg Lettuce: taken off.
    });
  });

  it('a pick with no row (Swiss) is a missing weight on the sandwich', () => {
    const l = line('sandwich_turkey', {
      size: 'regular',
      modifiers: [mod('sw_swiss'), mod('side_chips')],
      kitchen: [km('Swiss cheese'), km('Chips')],
    });
    expect(lineUsage(ctx, l.cart, l.priced)?.missing).toEqual(['sw_swiss']);
  });

  it('a drink, a salad and a size with no rows have no weight', () => {
    for (const l of [
      line('soda_2l', { size: 'regular', modifiers: [mod('coke')], kitchen: [km('Coke')] }),
      line('salad', { size: 'regular' }),
      line('pizza_combination', { size: 'small' }),
    ])
      expect(lineUsage(ctx, l.cart, l.priced)).toBeUndefined();
  });
});

function cart(lines: { cart: CartLine }[]): Cart {
  return {
    lines: lines.map((l) => l.cart),
    couponCodes: [],
    declinedComplimentary: [],
  };
}

describe('adding up orders', () => {
  it('multiplies by quantity and lists what had no weight, with counts', () => {
    const combos = line('pizza_combination', { quantity: 2 });
    const soda = line('soda_2l', {
      size: 'regular',
      quantity: 3,
      modifiers: [mod('coke')],
      kitchen: [km('Coke')],
    });
    const small = line('pizza_combination', { size: 'small' });
    const tally = new UsageTally();
    tally.addOrder(cart([combos, soda, small]), [combos.priced, soda.priced, small.priced], ctx);
    const usage = tally.usage();
    // Most first; equal amounts by name.
    expect(usage.map((r) => [r.name, r.theoreticalMilliOunces])).toEqual([
      ['Dough', 40000],
      ['Cheese', 16000],
      ['Pizza Sauce', 12000],
      ['Mushroom', 4000],
      ['Sausage', 4000],
      ['Pepperoni', 3000],
      ['Bell Pepper', 2000],
      ['Salami', 2000],
      ['White Onion', 2000],
      ['Black Olives', 1000],
    ]);
    const coverage = tally.coverage();
    expect(coverage.weighedQuantity).toBe(2);
    expect(coverage.noWeight).toEqual([
      {
        itemId: 'soda_2l',
        itemName: '2 Liter Soda',
        sizeKey: 'regular',
        sizeName: 'Regular',
        quantity: 3,
      },
      {
        itemId: 'pizza_combination',
        itemName: 'Combination',
        sizeKey: 'small',
        sizeName: 'small',
        quantity: 1,
      },
    ]);
    expect(coverage.missingWeights).toEqual([
      {
        ingredientKey: 'linguica',
        name: 'Linguica',
        itemId: 'pizza_combination',
        itemName: 'Combination',
        sizeKey: 'large',
        sizeName: 'Large',
        quantity: 2,
      },
    ]);
  });
});

describe('variance', () => {
  const names = (key: string) =>
    ({ pepperoni: 'Pepperoni', Cheese: 'Cheese', mushroom: 'Mushroom', bacon: 'Bacon' })[key];

  it('per ingredient: ounces, percent of theoretical, dollars at the cost per pound', () => {
    const exact = new Map([
      ['pepperoni', 10000 * 24], // 10 oz
      ['Cheese', 20000 * 24], // 20 oz
      ['mushroom', 3000 * 24 + 12], // 3.0005 oz: shown 3.001
    ]);
    const { rows, totals } = usageVariance(
      exact,
      [
        {
          ingredientKey: 'pepperoni',
          ingredientName: 'PEPPERONI',
          actualMilliOunces: 11000,
          costCentsPerLb: 400,
        },
        {
          ingredientKey: 'Cheese',
          ingredientName: 'Mozzarella',
          actualMilliOunces: 19000,
          costCentsPerLb: 320,
        },
        {
          ingredientKey: 'mushroom',
          ingredientName: 'Mushrooms',
          actualMilliOunces: 3000,
          costCentsPerLb: null,
        },
        // Only in ProfitPlus's file: theoretical 0.
        {
          ingredientKey: 'bacon',
          ingredientName: 'Bacon',
          actualMilliOunces: 2000,
          costCentsPerLb: 800,
        },
      ],
      names,
    );
    expect(rows).toEqual([
      // 2 oz × $8.00/lb ÷ 16 = $1.00.
      {
        ingredientKey: 'bacon',
        name: 'Bacon',
        theoreticalMilliOunces: 0,
        actualMilliOunces: 2000,
        varianceMilliOunces: 2000,
        varianceBps: null,
        costCentsPerLb: 800,
        varianceCents: 100,
      },
      // +1 oz of 10: 10.00%; 1 oz × $4.00/lb ÷ 16 = $0.25.
      {
        ingredientKey: 'pepperoni',
        name: 'Pepperoni',
        theoreticalMilliOunces: 10000,
        actualMilliOunces: 11000,
        varianceMilliOunces: 1000,
        varianceBps: 1000,
        costCentsPerLb: 400,
        varianceCents: 25,
      },
      // No cost: no dollars, sorted as $0. Exact variance −12 24ths of 72,012: −1.67 bps → −2.
      {
        ingredientKey: 'mushroom',
        name: 'Mushroom',
        theoreticalMilliOunces: 3001,
        actualMilliOunces: 3000,
        varianceMilliOunces: -1,
        varianceBps: -2,
        costCentsPerLb: null,
        varianceCents: null,
      },
      // −1 oz of 20: −5.00%; −1 oz × $3.20/lb ÷ 16 = −$0.20.
      {
        ingredientKey: 'Cheese',
        name: 'Cheese',
        theoreticalMilliOunces: 20000,
        actualMilliOunces: 19000,
        varianceMilliOunces: -1000,
        varianceBps: -500,
        costCentsPerLb: 320,
        varianceCents: -20,
      },
    ]);
    expect(totals).toEqual({
      theoreticalMilliOunces: 33001,
      actualMilliOunces: 35000,
      varianceMilliOunces: 1999,
      varianceCents: 105,
      unfavourableCents: 125,
      favourableCents: -20,
      costed: 3,
      notCosted: 1,
      notImported: 0,
    });
  });

  it('an ingredient used but not in the import has no actual, never zero, and comes last', () => {
    const { rows, totals } = usageVariance(
      new Map([
        ['pepperoni', 1500 * 24],
        ['Cheese', 8000 * 24],
        ['mushroom', 2000 * 24],
      ]),
      [
        {
          ingredientKey: 'pepperoni',
          ingredientName: 'Pepperoni',
          actualMilliOunces: 1500,
          costCentsPerLb: 400,
        },
      ],
      names,
    );
    expect(
      rows.map((r) => [
        r.name,
        r.theoreticalMilliOunces,
        r.actualMilliOunces,
        r.varianceMilliOunces,
        r.varianceCents,
      ]),
    ).toEqual([
      ['Pepperoni', 1500, 1500, 0, 0],
      ['Cheese', 8000, null, null, null],
      ['Mushroom', 2000, null, null, null],
    ]);
    expect(totals).toMatchObject({
      theoreticalMilliOunces: 1500,
      actualMilliOunces: 1500,
      notImported: 2,
    });
  });

  it('rounds half a cent away from zero, either way', () => {
    const cents = (actual: number, theoretical: number, cost: number) =>
      usageVariance(
        new Map([['pepperoni', theoretical * 24]]),
        [
          {
            ingredientKey: 'pepperoni',
            ingredientName: 'P',
            actualMilliOunces: actual,
            costCentsPerLb: cost,
          },
        ],
        names,
      ).rows[0]?.varianceCents;
    expect(cents(2000, 1000, 8)).toBe(1); // 1 oz × 8¢/lb ÷ 16 = 0.5¢
    expect(cents(1000, 2000, 8)).toBe(-1); // −0.5¢
    expect(cents(2000, 1000, 24)).toBe(2); // 1.5¢
    expect(cents(1999, 1000, 8)).toBe(0); // 0.4995¢
    expect(cents(1000, 1000, 800)).toBe(0);
  });

  it('an ingredient with neither usage nor an import is not listed', () => {
    const { rows } = usageVariance(new Map([['pepperoni', 0]]), [], names);
    expect(rows).toEqual([]);
  });

  it('divideHalfUp', () => {
    expect(divideHalfUp(5n, 2n)).toBe(3n);
    expect(divideHalfUp(-5n, 2n)).toBe(-3n);
    expect(divideHalfUp(4n, 3n)).toBe(1n);
    expect(divideHalfUp(-4n, 3n)).toBe(-1n);
    expect(divideHalfUp(0n, 7n)).toBe(0n);
  });
});
