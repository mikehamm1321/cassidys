import { MenuDocumentSchema } from '@cassidys/contracts';
import { describe, expect, it } from 'vitest';
import { MenuBuilderError, menuBuilder } from '../../src/menu/index';

/** The one-liner from the task card. */
function oneLiner() {
  return menuBuilder()
    .taxCategory('food', 0)
    .category('pizza')
    .topping('pepperoni', 200)
    .toppingGroup('toppings', ['pepperoni'])
    .pizza('pizza_cheese', { prices: { large: 1599 }, groups: ['toppings'] });
}

describe('menuBuilder', () => {
  it('builds the one-liner with sensible defaults', () => {
    const menu = oneLiner().build();
    expect(menu.locationId).toBe('loc_test');
    expect(menu.status).toBe('placeholder');
    expect(menu.taxCategories).toEqual([{ id: 'food', name: 'Food', rateBps: 0 }]);
    expect(menu.categories[0]).toMatchObject({ id: 'pizza', name: 'Pizza', sortOrder: 1 });

    const pizza = menu.items[0]!;
    expect(pizza).toMatchObject({
      id: 'pizza_cheese',
      name: 'Pizza Cheese',
      kind: 'PIZZA',
      categoryId: 'pizza',
      taxCategoryId: 'food',
      modifierGroupIds: ['toppings'],
    });
    expect(pizza.variants).toEqual([
      {
        id: 'large',
        sizeKey: 'large',
        name: 'Large',
        priceCents: 1599,
        sortOrder: 1,
        allowsSections: true,
      },
    ]);

    expect(menu.modifierGroups[0]).toMatchObject({
      id: 'toppings',
      minSelect: 0,
      maxSelect: null,
      portionable: true,
      modifierIds: ['pepperoni'],
    });
    expect(menu.modifiers[0]).toMatchObject({
      id: 'pepperoni',
      name: 'Pepperoni',
      defaultPriceCents: 200,
      pricesBySize: {},
      allowsPortions: true,
      countsAsTopping: true,
      tier: 'A',
    });
  });

  it('throws a readable error when an item references a missing tax category', () => {
    expect(() =>
      menuBuilder()
        .category('pizza')
        .pizza('pizza_cheese', { prices: { large: 1599 } })
        .build(),
    ).toThrow(/item "pizza_cheese" has no tax category/);

    expect(() =>
      menuBuilder()
        .taxCategory('food', 0)
        .category('pizza')
        .pizza('pizza_cheese', { prices: { large: 1599 }, taxCategoryId: 'bev' })
        .build(),
    ).toThrow(MenuBuilderError);
    expect(() =>
      menuBuilder()
        .taxCategory('food', 0)
        .category('pizza')
        .pizza('pizza_cheese', { prices: { large: 1599 }, taxCategoryId: 'bev' })
        .build(),
    ).toThrow(/references tax category "bev", which was never declared \(known: food\)/);
  });

  it('rejects a recipe on a non-pizza item (schema rule)', () => {
    // The builder only exposes `recipe` on pizza(), so reach the schema rule through the input.
    const input = menuBuilder()
      .taxCategory('food', 0)
      .category('sides')
      .topping('pepperoni', 200)
      .toppingGroup('toppings', ['pepperoni'])
      .item('breadsticks', { categoryId: 'sides', prices: 599, groups: ['toppings'] })
      .buildInput();
    input.items[0]!.recipe = { includedModifierIds: ['pepperoni'] };
    expect(() => MenuDocumentSchema.parse(input)).toThrow(/only PIZZA items have a recipe/);
  });

  it('round-trips its output through MenuDocumentSchema unchanged', () => {
    const built = menuBuilder('loc_rt')
      .taxCategory('food', 825, 'Prepared food')
      .taxCategory('bev', 0)
      .category('pizza', 'Pizzas', { kitchenStation: 'make_line' })
      .category('drinks')
      .modifier('crust_original')
      .modifier('crust_thin', { prices: { large: 100 } })
      .group('crust', ['crust_original', 'crust_thin'], {
        min: 1,
        max: 1,
        default: 'crust_original',
      })
      .topping('pepperoni', { medium: 150, large: 200 }, { printLabel: 'PEP' })
      .topping('chicken', { medium: 250, large: 300 }, { tier: 'B' })
      .toppingGroup('toppings', ['pepperoni', 'chicken'])
      .pizza('pizza_cheese', {
        prices: { medium: 1299, large: 1599 },
        groups: ['crust', 'toppings'],
      })
      .pizza('pizza_bbq', {
        prices: { medium: 1699, large: 1999 },
        groups: ['crust', 'toppings'],
        recipe: ['chicken'],
      })
      .item('soda_2l', { categoryId: 'drinks', prices: 349, taxCategoryId: 'bev' })
      .combo('deal', 1899, [
        {
          id: 'pizza',
          name: 'Large pizza',
          eligibleItemIds: ['pizza_cheese'],
          sizeKeys: ['large'],
        },
        { id: 'drink', name: 'Drink', eligibleCategoryIds: ['drinks'] },
      ])
      .coupon('save5', { description: '$5 off', type: 'FIXED', amountCents: 500 })
      .coupon('mon', {
        code: 'MONDAY',
        description: 'Monday 10%',
        type: 'PERCENT',
        percentBps: 1000,
        days: ['MON'],
        automatic: true,
      })
      .priceRule('lunch', {
        days: ['MON'],
        startTime: '11:00',
        endTime: '14:00',
        overrides: [{ itemId: 'pizza_cheese', variantId: 'medium', priceCents: 999 }],
      })
      .zone('zone_a', 300, {
        minimumSubtotalCents: 1500,
        shape: { kind: 'RADIUS_MILES', miles: 3 },
      })
      .deliveryFeeTaxable(true)
      .policies({ splitPricing: 'AVERAGE' })
      .hours({ MON: [{ open: '11:00', close: '22:00' }] })
      .status('verified')
      .build();

    expect(MenuDocumentSchema.parse(built)).toEqual(built);
    expect(built.coupons.map((c) => c.code)).toEqual(['SAVE5', 'MONDAY']);
    expect(built.policies.splitPricing).toBe('AVERAGE');
    expect(built.policies.halfPortionFactor).toEqual({ numerator: 1, denominator: 2 });
    expect(built.delivery.feeTaxable).toBe(true);
    expect(built.items[2]!.variants).toEqual([
      {
        id: 'regular',
        sizeKey: 'regular',
        name: 'Regular',
        priceCents: 349,
        sortOrder: 0,
        allowsSections: true,
      },
    ]);
  });

  it('gives each buildInput() call its own copy', () => {
    const b = oneLiner();
    const first = b.buildInput();
    const second = b.buildInput();
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    first.items[0]!.name = 'mutated';
    expect(second.items[0]!.name).toBe('Pizza Cheese');
    expect(b.build().items[0]!.name).toBe('Pizza Cheese');
  });

  it('surfaces schema errors from invalid constructions immediately', () => {
    expect(() => oneLiner().coupon('bad', { description: 'x', type: 'PERCENT' }).build()).toThrow(
      /PERCENT coupon needs percentBps/,
    );
    expect(() => oneLiner().topping('ghost_priced', { xlarge: 100 }).build()).toThrow(
      /no variant uses size key \\?"xlarge\\?"/,
    );
  });
});
