import { describe, expect, it } from 'vitest';
import {
  BYO_PAN_RECIPE_KEY,
  buildRecipeTable,
  kitchenAmounts,
  parseIngredientListCsv,
  type RecipeMenu,
  type Portion,
  type RecipePortionRow,
} from '../src/index';

/**
 * The owner's ingredient list (2026-11-28, exported from SP-1, kept as
 * docs/discovery/ingredient-list-2026-11-28.csv). Owner, 2026-11-28: the whole-pizza weight is
 * `standard_quantity`; "Unit is ounces too"; "pan gets its own weight". Rows below are copied
 * from that file (Bacon and Artichoke), plus made-up rows for the cases the file has no example of.
 */
const header =
  'ingredient,menu_group,screen_order,inactive,fmg_name,picture,button_name,ticket_name,button_color_group,multiple,exclude_from_coupons,inventory_item,ingredient_report,group_size,replace_gs_base_inventory,standard_price_code,standard_quantity,additional_price_code,additional_quantity,quantity_unit,top,source_image';
const bacon = (size: string, std: string, add: string, unit = 'Unit', inactive = 'False') =>
  `BACON,PIZZA,15,${inactive},,BACON,BACON,BACON,0,True,False,,False,${size},False,LPT,${std},LPT,${add},${unit},1,IMG_4165.jpeg`;

describe('reading the SP-1 ingredient list', () => {
  const csv = [
    header,
    bacon('EXTRA LARGE', '4.500', '4.000'),
    bacon('LARGE', '4.000', '3.500'),
    bacon('LARGE PAN', '3.500', '2.500'),
    bacon('PERSONAL PAN', '1.000', '0.750'),
    bacon('HEART SHAPED', '0.000', '0.000'),
    'ARTICHOKE,PIZZA,30,False,,ARTICHOK,ARTICHOKE,ARTICHOKE,0,True,False,,False,MEDIUM,False,MPT,3.500,MPT,3.000,Unit,1,IMG_4164.jpeg',
    'HAM,PIZZA,13,False,,HAM,HAM,HAM,0,True,False,HAM,False,SMALL,False,SPT,2.500,SPT,2.000,OZ,1,IMG_4168.jpeg',
    '',
  ].join('\r\n');
  const parsed = parseIngredientListCsv(csv);

  it('takes the standard quantity as the whole-pizza weight, never the additional one', () => {
    expect(parsed.rows.map((r) => [r.ingredient, r.sizeKey, r.pan, r.milliOunces])).toEqual([
      ['BACON', 'xlarge', false, 4500],
      ['BACON', 'large', false, 4000],
      ['BACON', 'large', true, 3500],
      ['BACON', 'personal', true, 1000],
      ['ARTICHOKE', 'medium', false, 3500],
      ['HAM', 'small', false, 2500],
    ]);
    expect(parsed.bad).toEqual([]);
  });
  it('reads "Unit" and "OZ" both as ounces', () => {
    expect(parsed.rows.find((r) => r.ingredient === 'HAM')?.milliOunces).toBe(2500);
    expect(parsed.rows.find((r) => r.ingredient === 'ARTICHOKE')?.milliOunces).toBe(3500);
  });
  it('skips heart-shaped rows: the menu sells no heart-shaped pizza', () => {
    expect(parsed.skipped).toEqual([
      expect.objectContaining({ line: 6, ingredient: 'BACON', groupSize: 'HEART SHAPED' }),
    ]);
  });
  it('skips an inactive row, another menu group and a zero weight, and says why', () => {
    const r = parseIngredientListCsv(
      [
        header,
        bacon('LARGE', '4.000', '3.500', 'Unit', 'True'),
        bacon('MEDIUM', '0.000', '0.000'),
        bacon('SMALL', '2.000', '1.750').replace(',PIZZA,', ',SANDWICH,'),
      ].join('\n'),
    );
    expect(r.rows).toEqual([]);
    expect(r.skipped.map((s) => s.line)).toEqual([2, 3, 4]);
    expect(r.bad).toEqual([]);
  });
  it('refuses, and never guesses, an unknown size, an unknown unit or an unreadable weight', () => {
    const r = parseIngredientListCsv(
      [
        header,
        bacon('JUMBO', '4.000', '3.500'),
        bacon('LARGE', '4.000', '3.500', 'LB'),
        bacon('SMALL', 'lots', '1.750'),
      ].join('\n'),
    );
    expect(r.rows).toEqual([]);
    expect(r.bad.map((b) => b.line)).toEqual([2, 3, 4]);
  });
  it('refuses the same ingredient and size twice', () => {
    const r = parseIngredientListCsv(
      [header, bacon('LARGE', '4.000', '3.500'), bacon('LARGE', '4.500', '3.500')].join('\n'),
    );
    expect(r.rows).toHaveLength(1);
    expect(r.bad).toEqual([expect.objectContaining({ line: 3 })]);
  });
  it('refuses a file without the columns it needs', () => {
    const r = parseIngredientListCsv('Pizza,Ingredient,XL (oz)\nBYO,Bacon,4');
    expect(r.rows).toEqual([]);
    expect(r.bad[0]?.line).toBe(1);
  });
});

describe('a pan pizza prints the pan weight', () => {
  const menu: RecipeMenu = {
    items: [
      { id: 'cheese', kind: 'PIZZA', name: 'Cheese' },
      { id: 'hawaiian', kind: 'PIZZA', name: 'Hawaiian', recipe: { includedModifierIds: ['ham'] } },
    ],
    modifiers: [
      { id: 'bacon', name: 'Bacon' },
      { id: 'ham', name: 'Ham' },
      { id: 'garlic', name: 'Garlic' },
      { id: 'crust_pan', name: 'Pan crust', printLabel: 'PAN' },
    ],
    modifierGroups: [
      { id: 'toppings', modifierIds: ['bacon', 'ham', 'garlic'], portionable: true },
      { id: 'crust', modifierIds: ['crust_pan'] },
    ],
  };
  const large = (recipeKey: string, ingredientKey: string, position: number, milli: number) =>
    ({
      recipeKey,
      ingredientKey,
      sizeKey: 'large',
      position,
      milliOunces: milli,
    }) satisfies RecipePortionRow;
  const table = buildRecipeTable([
    large('byo', 'Dough', 0, 21000),
    large('byo', 'bacon', 1, 4000),
    large('byo', 'garlic', 2, 500),
    large(BYO_PAN_RECIPE_KEY, 'bacon', 0, 3500),
    large('hawaiian', 'ham', 0, 4000),
  ]);
  const mod = (modifierId: string, action = 'ADD', portion = 'WHOLE') =>
    ({ modifierId, action, portion, quantity: 1 }) as never;
  const amounts = (modifiers: never[], kitchen: [string, string, Portion][], itemId = 'cheese') =>
    kitchenAmounts({
      menu,
      table,
      sizeKey: 'large',
      line: { itemId, modifiers },
      kitchenModifiers: kitchen.map(([label, action, portion]) => ({ label, action, portion })),
    });

  it('bacon on a large pan is 3.5 oz; on a regular large it stays 4 oz', () => {
    expect(
      amounts(
        [mod('crust_pan'), mod('bacon')],
        [
          ['PAN', 'ADD', 'WHOLE'],
          ['Bacon', 'ADD', 'WHOLE'],
        ],
      )?.modifiers,
    ).toEqual([null, 3500]);
    expect(amounts([mod('bacon')], [['Bacon', 'ADD', 'WHOLE']])?.modifiers).toEqual([4000]);
  });
  it('a half on a pan gets half the pan weight', () => {
    expect(
      amounts(
        [mod('crust_pan'), mod('bacon', 'ADD', 'LEFT')],
        [
          ['PAN', 'ADD', 'WHOLE'],
          ['1st Half Bacon', 'ADD', 'LEFT'],
        ],
      )?.modifiers,
    ).toEqual([null, 1750]);
  });
  it('extra on a pan is 1.5 times the pan weight', () => {
    expect(
      amounts(
        [mod('crust_pan'), mod('bacon', 'EXTRA')],
        [
          ['PAN', 'ADD', 'WHOLE'],
          ['EXTRA Bacon', 'EXTRA', 'WHOLE'],
        ],
      )?.modifiers,
    ).toEqual([null, 5250]);
  });
  it('a topping with no pan weight keeps its regular weight', () => {
    expect(
      amounts(
        [mod('crust_pan'), mod('garlic')],
        [
          ['PAN', 'ADD', 'WHOLE'],
          ['Garlic', 'ADD', 'WHOLE'],
        ],
      )?.modifiers,
    ).toEqual([null, 500]);
  });
  it('the base still comes from build your own, and a specialty keeps its own recipe', () => {
    expect(amounts([mod('crust_pan')], [['PAN', 'ADD', 'WHOLE']])?.recipe).toEqual([
      { portion: 'WHOLE', label: 'Dough', milliOunces: 21000 },
    ]);
    expect(
      amounts([mod('crust_pan')], [['PAN', 'ADD', 'WHOLE']], 'hawaiian')?.recipe.map(
        (r) => r.milliOunces,
      ),
    ).toEqual([4000]);
  });
  it('a pan specialty with added bacon uses the pan weight for the bacon', () => {
    expect(
      amounts(
        [mod('crust_pan'), mod('bacon')],
        [
          ['PAN', 'ADD', 'WHOLE'],
          ['Bacon', 'ADD', 'WHOLE'],
        ],
        'hawaiian',
      )?.modifiers,
    ).toEqual([null, 3500]);
  });
});
