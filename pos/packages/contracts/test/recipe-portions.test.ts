import { describe, expect, it } from 'vitest';
import {
  buildRecipeTable,
  kitchenAmounts,
  ouncesToMilli,
  parseRecipeCsv,
  type RecipeMenu,
  type RecipePortionRow,
} from '../src/recipe-portions';

const csv = [
  'RECIPE DATABASE  -  Backend Reference (do not edit formulas),,,,,,,,,,,,,',
  'Pizza,Ingredient,XL (oz),L (oz),M (oz),S (oz),P (oz),Cost/oz,XL $,L $,M$,S $,P $,Check',
  'Combination,Pepperoni,1.75,1.5,1,0.75,0.35,0.30,9.99,0.45,0.30,0.22,0.10,',
  'BYO,Jalapeño,6,5,4,3,1,0.06,0.3794,0.32,0.25,0.19,0.06,',
  'Twists,Garlic,,0.375,,0.185,,0.1,0,0,0,0,0,',
  'Italian,Italian seasoning,0.175,0.125,0.075,0.025,0.015',
  '',
].join('\r\n');

describe('recipe file parsing', () => {
  const parsed = parseRecipeCsv(`${String.fromCharCode(0xfeff)}${csv}`);
  it('skips the title row, header row and blank rows', () => {
    expect(parsed.rows.map((r) => `${r.pizza}/${r.ingredient}`)).toEqual([
      'Combination/Pepperoni',
      'BYO/Jalapeño',
      'Twists/Garlic',
      'Italian/Italian seasoning',
    ]);
    expect(parsed.bad).toEqual([]);
  });
  it('reads ounces as thousandths and keeps accented names', () => {
    expect(parsed.rows[0]?.milli).toEqual({
      xlarge: 1750,
      large: 1500,
      medium: 1000,
      small: 750,
      personal: 350,
    });
    expect(parsed.rows[3]?.milli.xlarge).toBe(175);
  });
  it('leaves a blank size out', () => {
    expect(parsed.rows[2]?.milli).toEqual({ large: 375, small: 185 });
  });
  it('never carries the cost columns', () => {
    expect(JSON.stringify(parsed)).not.toContain('9.99');
    expect(Object.keys(parsed.rows[0] ?? {})).toEqual(['line', 'pizza', 'ingredient', 'milli']);
  });
  it('reports an amount it cannot read and skips that row', () => {
    const r = parseRecipeCsv('Pizza,Ingredient\nX,Y,lots,1');
    expect(r.rows).toEqual([]);
    expect(r.bad[0]?.line).toBe(2);
  });
  it('ouncesToMilli is exact', () => {
    expect(ouncesToMilli('1.575')).toBe(1575);
    expect(ouncesToMilli('12')).toBe(12000);
    expect(ouncesToMilli('1.5555')).toBeUndefined();
    expect(ouncesToMilli('-1')).toBeUndefined();
  });
});

const menu: RecipeMenu = {
  items: [
    { id: 'cheese', kind: 'PIZZA' },
    {
      id: 'combo',
      kind: 'PIZZA',
      name: 'Combination',
      recipe: { includedModifierIds: ['pepperoni', 'mushroom'] },
    },
    { id: 'hawaiian', kind: 'PIZZA', name: 'Hawaiian', recipe: { includedModifierIds: ['ham'] } },
    { id: 'wings', kind: 'STANDARD' },
  ],
  modifiers: [
    { id: 'pepperoni', name: 'Pepperoni' },
    { id: 'mushroom', name: 'Mushroom' },
    { id: 'ham', name: 'Ham' },
    { id: 'bacon', name: 'Bacon' },
  ],
};
const row = (
  recipeKey: string,
  ingredientKey: string,
  position: number,
  milliOunces: number,
): RecipePortionRow => ({ recipeKey, ingredientKey, sizeKey: 'large', position, milliOunces });
const table = buildRecipeTable([
  row('combo', 'Dough', 0, 21000),
  row('combo', 'pepperoni', 1, 1500),
  row('combo', 'mushroom', 2, 4500),
  row('hawaiian', 'ham', 0, 4000),
  row('byo', 'bacon', 0, 3000),
  row('byo', 'pepperoni', 1, 4500),
  row('byo', 'Dough', 2, 21000),
]);
const mod = (modifierId: string, action: string, portion = 'WHOLE', extra = {}) =>
  ({ modifierId, action, portion, quantity: 1, ...extra }) as never;
const base = { menu, table, sizeKey: 'large' };

describe('kitchen amounts', () => {
  it('lists a whole specialty recipe in file order', () => {
    const a = kitchenAmounts({
      ...base,
      line: { itemId: 'combo', modifiers: [] },
      kitchenModifiers: [],
    });
    expect(a?.recipe.map((r) => [r.label, r.milliOunces, r.portion])).toEqual([
      ['Dough', 21000, 'WHOLE'],
      ['Pepperoni', 1500, 'WHOLE'],
      ['Mushroom', 4500, 'WHOLE'],
    ]);
    expect(a?.sections).toBeUndefined();
  });
  it('an added topping uses the build-your-own amount', () => {
    const a = kitchenAmounts({
      ...base,
      line: { itemId: 'combo', modifiers: [mod('bacon', 'ADD')] },
      kitchenModifiers: [{ label: 'Bacon', portion: 'WHOLE', action: 'ADD' }],
    });
    expect(a?.modifiers).toEqual([3000]);
  });
  it('a removal drops the recipe line and has no amount', () => {
    const a = kitchenAmounts({
      ...base,
      line: { itemId: 'combo', modifiers: [mod('mushroom', 'REMOVE')] },
      kitchenModifiers: [{ label: 'NO MUSHROOM', portion: 'WHOLE', action: 'REMOVE' }],
    });
    expect(a?.recipe.map((r) => r.label)).toEqual(['Dough', 'Pepperoni']);
    expect(a?.modifiers).toEqual([null]);
  });
  it('extra is 1.5 times and light half, replacing the recipe line', () => {
    const a = kitchenAmounts({
      ...base,
      line: { itemId: 'combo', modifiers: [mod('pepperoni', 'EXTRA'), mod('mushroom', 'LIGHT')] },
      kitchenModifiers: [
        { label: 'XTRA Pepperoni', portion: 'WHOLE', action: 'EXTRA' },
        { label: 'LIGHT Mushroom', portion: 'WHOLE', action: 'LIGHT' },
      ],
    });
    expect(a?.modifiers).toEqual([2250, 2250]);
    expect(a?.recipe.map((r) => r.label)).toEqual(['Dough']);
  });
  it('halves print each recipe at half under its side', () => {
    const a = kitchenAmounts({
      ...base,
      line: {
        itemId: 'cheese',
        modifiers: [],
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'combo', modifiers: [] },
            { portion: 'RIGHT', itemId: 'hawaiian', modifiers: [mod('bacon', 'ADD', 'RIGHT')] },
          ],
        },
      } as never,
      kitchenModifiers: [{ label: 'Bacon', portion: 'RIGHT', action: 'ADD' }],
    });
    expect(a?.recipe.map((r) => [r.portion, r.label, r.milliOunces])).toEqual([
      ['LEFT', 'Dough', 10500],
      ['LEFT', 'Pepperoni', 750],
      ['LEFT', 'Mushroom', 2250],
      ['RIGHT', 'Ham', 2000],
    ]);
    expect(a?.modifiers).toEqual([1500]);
    // A split pizza names each part so the ticket can head its group; a whole pizza has none.
    expect(a?.sections).toEqual([
      { portion: 'LEFT', name: 'Combination' },
      { portion: 'RIGHT', name: 'Hawaiian' },
    ]);
  });
  // Owner, 2026-11-25 (Q-115): "make it proportional to the whole pizza weights, for example if
  // a large has 4 oz pepperoni then half has 2 oz pepperoni." A topping on part of a pizza gets
  // that part's share of the whole-pizza build-your-own weight; a weight typed in later in the
  // back office follows the same rule with nothing else to enter.
  it('a topping on part of a pizza gets its share of the whole-pizza weight', () => {
    const kitchenModifiers = [
      { label: 'Pepperoni', portion: 'WHOLE', action: 'ADD' },
      { label: 'Pepperoni', portion: 'LEFT', action: 'ADD' },
      { label: 'Pepperoni', portion: 'T1', action: 'ADD' },
      { label: 'Pepperoni', portion: 'Q2', action: 'ADD' },
      { label: 'XTRA Pepperoni', portion: 'RIGHT', action: 'EXTRA' },
      { label: 'LIGHT Bacon', portion: 'LEFT', action: 'LIGHT' },
    ] as const;
    for (const [i, km] of kitchenModifiers.entries()) {
      const a = kitchenAmounts({
        ...base,
        line: {
          itemId: 'cheese',
          modifiers: [mod(km.action === 'LIGHT' ? 'bacon' : 'pepperoni', km.action, km.portion)],
        },
        kitchenModifiers: [km],
      });
      // Large pepperoni 4.5 oz, bacon 3 oz: whole, half, third, quarter, extra half, light half.
      expect(a?.modifiers[0]).toBe([4500, 2250, 1500, 1125, 3375, 750][i]);
    }
  });
  it('a build-your-own pizza lists only its base', () => {
    const a = kitchenAmounts({
      ...base,
      line: { itemId: 'cheese', modifiers: [] },
      kitchenModifiers: [],
    });
    expect(a?.recipe.map((r) => r.label)).toEqual(['Dough']);
  });
  it('is undefined with no recipes, for a non-pizza, or when nothing has an amount', () => {
    const line = { itemId: 'combo', modifiers: [] };
    expect(
      kitchenAmounts({ ...base, table: buildRecipeTable([]), line, kitchenModifiers: [] }),
    ).toBeUndefined();
    expect(
      kitchenAmounts({ ...base, line: { itemId: 'wings', modifiers: [] }, kitchenModifiers: [] }),
    ).toBeUndefined();
    expect(
      kitchenAmounts({ ...base, sizeKey: 'small', line, kitchenModifiers: [] }),
    ).toBeUndefined();
  });
});

describe('a forced choice in the recipe file (Pesto Chicken: bacon or no bacon)', () => {
  const choiceMenu: RecipeMenu = {
    items: [
      {
        id: 'pesto',
        kind: 'PIZZA',
        recipe: { includedModifierIds: ['chicken'] },
        modifierGroupIds: ['toppings', 'pc'],
      },
    ],
    modifiers: [
      { id: 'chicken', name: 'Chicken' },
      { id: 'bacon', name: 'Bacon' },
      { id: 'pc_bacon', name: 'Bacon', printLabel: 'BACON' },
      { id: 'pc_no_bacon', name: 'No bacon', printLabel: 'NO BACON' },
    ],
    modifierGroups: [
      { id: 'toppings', modifierIds: ['chicken', 'bacon'], portionable: true },
      { id: 'pc', modifierIds: ['pc_bacon', 'pc_no_bacon'] },
    ],
  };
  const choiceTable = buildRecipeTable([
    row('pesto', 'chicken', 0, 5000),
    row('pesto', 'pc_bacon', 1, 3250),
    row('byo', 'bacon', 0, 9999),
  ]);
  const input = { menu: choiceMenu, table: choiceTable, sizeKey: 'large' };

  it('prints the amount with the choice, not in the recipe list', () => {
    const a = kitchenAmounts({
      ...input,
      line: { itemId: 'pesto', modifiers: [mod('pc_bacon', 'ADD')] },
      kitchenModifiers: [{ label: 'BACON', portion: 'WHOLE', action: 'ADD' }],
    });
    expect(a?.recipe.map((r) => r.label)).toEqual(['Chicken']);
    expect(a?.modifiers).toEqual([3250]);
  });
  it('lists a menu ingredient the file has no row for, without an amount', () => {
    const withGarlic: RecipeMenu = {
      ...choiceMenu,
      items: [
        {
          id: 'pesto',
          kind: 'PIZZA',
          recipe: { includedModifierIds: ['chicken', 'garlic'] },
          modifierGroupIds: ['toppings', 'pc'],
        },
      ],
      modifiers: [...choiceMenu.modifiers, { id: 'garlic', name: 'Garlic' }],
    };
    const a = kitchenAmounts({
      ...input,
      menu: withGarlic,
      line: { itemId: 'pesto', modifiers: [] },
      kitchenModifiers: [],
    });
    expect(a?.recipe.map((r) => [r.label, r.milliOunces])).toEqual([
      ['Chicken', 5000],
      ['Garlic', null],
    ]);
  });
  it('prints no bacon amount when No bacon is chosen', () => {
    const a = kitchenAmounts({
      ...input,
      line: { itemId: 'pesto', modifiers: [mod('pc_no_bacon', 'ADD')] },
      kitchenModifiers: [{ label: 'NO BACON', portion: 'WHOLE', action: 'ADD' }],
    });
    expect(a?.recipe.map((r) => r.label)).toEqual(['Chicken']);
    expect(a?.modifiers).toEqual([null]);
  });
});
