import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Owner, 2026-11-09: the Pizza Sandwich takes up to three pizza toppings, with chips or a
 * salad like every sandwich; the sandwiches' cheese is a forced choice (American, Swiss or
 * no cheese). The toppings are included in the 9.89 (Q-28 default until the owner says).
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-09T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const menu = cassidysMenu('loc_hub');

function run(lines: object[]) {
  return price(CartSchema.parse({ lines }), menu, ctx);
}
const mods = (...ids: string[]) => ids.map((modifierId) => ({ modifierId }));
const errorCodes = (lines: object[]) => {
  const q = run(lines);
  return q.ok ? [] : q.errors.map((e) => e.code);
};

describe('Pizza Sandwich', () => {
  it('is on the menu and orderable', () => {
    const item = menu.items.find((i) => i.id === 'sandwich_pizza');
    expect(item?.active).toBe(true);
    expect(item?.categoryId).toBe('sandwiches');
  });

  it('includes three toppings in the 9.89', () => {
    const q = run([
      {
        itemId: 'sandwich_pizza',
        variantId: 'regular',
        modifiers: mods('side_chips', 'pepperoni', 'mushroom', 'ham'),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(989);
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toEqual(
      expect.arrayContaining(['Chips', 'Pepperoni', 'Mushroom', 'Ham']),
    );
  });

  it('refuses a fourth topping', () => {
    expect(
      errorCodes([
        {
          itemId: 'sandwich_pizza',
          variantId: 'regular',
          modifiers: mods('side_chips', 'pepperoni', 'mushroom', 'ham', 'bacon'),
        },
      ]),
    ).toContain('MAX_SELECTIONS_EXCEEDED');
  });

  it('offers every pizza topping except the Large-only ones', () => {
    const group = menu.modifierGroups.find((g) => g.id === 'pizza_sandwich_toppings');
    expect(group?.modifierIds).toContain('linguica');
    expect(group?.modifierIds).toContain('pineapple');
    expect(group?.modifierIds).not.toContain('strawberries');
    expect(group?.modifierIds).not.toContain('cream_cheese');
  });

  it('takes chips or a salad, and extra or no cheese', () => {
    const q = run([
      {
        itemId: 'sandwich_pizza',
        variantId: 'regular',
        modifiers: mods('side_salad', 'ranch_dressing', 'sw_extra_cheese', 'salami'),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(989);
  });

  it('cannot go on without chips or a salad (forced, nothing picked for the cashier)', () => {
    expect(
      errorCodes([{ itemId: 'sandwich_pizza', variantId: 'regular', modifiers: mods('ham') }]),
    ).toContain('REQUIRED_GROUP_MISSING');
  });

  it('leaves pizza topping prices alone', () => {
    const q = run([
      { itemId: 'pizza_cheese', variantId: 'large', modifiers: mods('pepperoni', 'ham') },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(2189 + 310 + 310);
  });
});

describe('sandwich cheese (forced choice)', () => {
  const sandwiches = [
    'sandwich_pastrami',
    'sandwich_salami',
    'sandwich_ham',
    'sandwich_turkey',
    'sandwich_combo',
  ];

  it.each(sandwiches)('%s cannot go on without a cheese choice', (itemId) => {
    expect(errorCodes([{ itemId, variantId: 'regular', modifiers: mods('side_chips') }])).toContain(
      'REQUIRED_GROUP_MISSING',
    );
  });

  it.each(['sw_american', 'sw_swiss', 'sw_no_cheese'])('takes %s', (cheese) => {
    const q = run([
      { itemId: 'sandwich_combo', variantId: 'regular', modifiers: mods('side_chips', cheese) },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(989);
  });

  it('takes only one cheese', () => {
    expect(
      errorCodes([
        {
          itemId: 'sandwich_ham',
          variantId: 'regular',
          modifiers: mods('side_chips', 'sw_american', 'sw_swiss'),
        },
      ]),
    ).toContain('MAX_SELECTIONS_EXCEEDED');
  });

  it('keeps extra cheese as an extra', () => {
    // Wave 17: the side salad now asks its dressing, so the cart answers it.
    const q = run([
      {
        itemId: 'sandwich_turkey',
        variantId: 'regular',
        modifiers: mods('side_salad', 'no_dressing', 'sw_swiss', 'sw_extra_cheese'),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
  });

  it('needs chips or a salad too, asked, not assumed', () => {
    expect(
      errorCodes([
        { itemId: 'sandwich_pastrami', variantId: 'regular', modifiers: mods('sw_swiss') },
      ]),
    ).toContain('REQUIRED_GROUP_MISSING');
    expect(
      errorCodes([
        {
          itemId: 'sandwich_pastrami',
          variantId: 'regular',
          modifiers: mods('sw_swiss', 'side_chips', 'side_salad'),
        },
      ]),
    ).toContain('MAX_SELECTIONS_EXCEEDED');
  });
});

/**
 * Owner, 2026-11-13: "sandwich type selected -> choice of cheese -> chips or salad ->
 * dressing -> list ingredients/add ons", and the salad's dressing is forced.
 */
describe('the sandwich sequence (wave 17)', () => {
  const groupsInOrder = (itemId: string) => {
    const item = menu.items.find((i) => i.id === itemId);
    const groups = (item?.modifierGroupIds ?? []).map((id) =>
      menu.modifierGroups.find((g) => g.id === id),
    );
    return groups
      .slice()
      .sort((a, b) => (a?.sortOrder ?? 0) - (b?.sortOrder ?? 0))
      .map((g) => g?.id);
  };
  const meat = [
    'sandwich_pastrami',
    'sandwich_salami',
    'sandwich_ham',
    'sandwich_turkey',
    'sandwich_combo',
  ];

  // Wave 19: then what the sandwich comes with (lettuce, tomato, mayo, mustard).
  it.each(meat)('%s asks cheese, side, the salad dressing, then extras', (itemId) => {
    expect(groupsInOrder(itemId)).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
      'sandwich_comes_with',
    ]);
    // The item lists them in the same order.
    expect(menu.items.find((i) => i.id === itemId)?.modifierGroupIds).toEqual(
      groupsInOrder(itemId),
    );
  });

  it('the Pizza Sandwich asks cheese, side, the salad dressing, then toppings', () => {
    expect(groupsInOrder('sandwich_pizza')).toEqual([
      'pizza_sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'pizza_sandwich_toppings',
    ]);
  });

  it('the dressing is forced, one only, asked with the side salad, No dressing included', () => {
    const g = menu.modifierGroups.find((x) => x.id === 'sandwich_salad_dressing');
    expect(g).toMatchObject({
      name: 'Dressing',
      minSelect: 1,
      maxSelect: 1,
      requiresModifierIds: ['side_salad'],
      sortOrder: 3,
      modifierIds: [
        'ranch_dressing',
        'thousand_island',
        'italian_dressing',
        'blue_cheese',
        'no_dressing',
      ],
    });
    expect(g?.defaultModifierIds).toEqual([]);
  });

  it('the old optional dressing group is gone; the Salad keeps its own', () => {
    expect(menu.modifierGroups.some((g) => g.id === 'dressing')).toBe(false);
    expect(menu.items.find((i) => i.id === 'salad')?.modifierGroupIds).toEqual(['salad_dressing']);
  });

  it('the extras keep their members, then the meat add-ons (wave 18), all free (Q-28)', () => {
    expect(menu.modifierGroups.find((g) => g.id === 'sandwich_extras')).toMatchObject({
      minSelect: 0,
      maxSelect: null,
      modifierIds: [
        'sw_extra_cheese',
        'sw_onion',
        'sw_red_onion',
        'sw_jalapeno',
        'sw_add_pastrami',
        'sw_add_salami',
        'sw_add_ham',
        'sw_add_turkey',
        'sw_add_pepperoni',
      ],
    });
  });

  // Owner, 2026-11-14: "The sandwich meats: pastrami, salami, ham, turkey. Also put a button
  // for pepperoni." No price named, so free until he names one (H-MONEY-POLICY).
  it('a ham sandwich with pastrami added is 9.89 and the kitchen reads ADD PASTRAMI', () => {
    const q = run([
      {
        itemId: 'sandwich_ham',
        variantId: 'regular',
        modifiers: mods('sw_american', 'side_chips', 'sw_add_pastrami'),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(989);
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toContain('ADD PASTRAMI');
  });

  it.each(meat)('%s takes all five meat add-ons at once, still 9.89', (itemId) => {
    const q = run([
      {
        itemId,
        variantId: 'regular',
        modifiers: mods(
          'sw_swiss',
          'side_chips',
          'sw_add_pastrami',
          'sw_add_salami',
          'sw_add_ham',
          'sw_add_turkey',
          'sw_add_pepperoni',
        ),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.subtotalCents).toBe(989);
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toEqual(
      expect.arrayContaining([
        'ADD PASTRAMI',
        'ADD SALAMI',
        'ADD HAM',
        'ADD TURKEY',
        'ADD PEPPERONI',
      ]),
    );
  });

  it('the Pizza Sandwich does not take a meat add-on (it has its toppings)', () => {
    expect(
      errorCodes([
        {
          itemId: 'sandwich_pizza',
          variantId: 'regular',
          modifiers: mods('side_chips', 'sw_add_pastrami'),
        },
      ]),
    ).toContain('MODIFIER_NOT_ALLOWED');
  });

  it.each([...meat, 'sandwich_pizza'])('%s with a side salad must say the dressing', (itemId) => {
    const cheese = itemId === 'sandwich_pizza' ? [] : ['sw_swiss'];
    const q = run([{ itemId, variantId: 'regular', modifiers: mods(...cheese, 'side_salad') }]);
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.groupId])).toEqual([
      ['REQUIRED_GROUP_MISSING', 'sandwich_salad_dressing'],
    ]);
  });

  it.each(['ranch_dressing', 'thousand_island', 'italian_dressing', 'blue_cheese', 'no_dressing'])(
    'a side salad with %s is 9.89',
    (dressing) => {
      const q = run([
        {
          itemId: 'sandwich_ham',
          variantId: 'regular',
          modifiers: mods('sw_american', 'side_salad', dressing),
        },
      ]);
      if (!q.ok) throw new Error(JSON.stringify(q.errors));
      expect(q.subtotalCents).toBe(989);
    },
  );

  it('chips: no dressing asked, and a dressing is refused', () => {
    const ok = run([
      {
        itemId: 'sandwich_ham',
        variantId: 'regular',
        modifiers: mods('sw_american', 'side_chips'),
      },
    ]);
    if (!ok.ok) throw new Error(JSON.stringify(ok.errors));
    expect(ok.subtotalCents).toBe(989);
    expect(
      errorCodes([
        {
          itemId: 'sandwich_ham',
          variantId: 'regular',
          modifiers: mods('sw_american', 'side_chips', 'ranch_dressing'),
        },
      ]),
    ).toEqual(['GROUP_NOT_APPLICABLE']);
  });

  it('prints the dressing on the kitchen ticket', () => {
    const q = run([
      {
        itemId: 'sandwich_pizza',
        variantId: 'regular',
        modifiers: mods('side_salad', 'blue_cheese', 'pepperoni'),
      },
    ]);
    if (!q.ok) throw new Error(JSON.stringify(q.errors));
    expect(q.lines[0]?.kitchen.modifiers.map((m) => m.label)).toEqual(
      expect.arrayContaining(['Side green salad', 'Blue Cheese', 'Pepperoni']),
    );
  });
});

describe('the toppings the shop serves (wave 17, the poster)', () => {
  // The poster's nineteen in the owner's order of 2026-11-14 (wave 19: "The mushroom and bell
  // pepper should all be on the first page of ingredients and the anchovies, zucchini on the
  // second").
  const poster = [
    'salami',
    'pepperoni',
    'sausage',
    'linguica',
    'ham',
    'bacon',
    'chorizo',
    'mushroom',
    'bell_pepper',
    'garlic',
    'anchovies',
    'zucchini',
    'artichoke_hearts',
    'jalapeno',
    'black_olives',
    'pineapple',
    'tomatoes',
    'white_onion',
    'red_onion',
  ];

  it('the Pizza Sandwich offers exactly the poster’s nineteen, in the owner’s order', () => {
    expect(
      menu.modifierGroups.find((g) => g.id === 'pizza_sandwich_toppings')?.modifierIds,
    ).toEqual(poster);
  });

  it('the pizza toppings are the poster’s, meats first, plus what specialties include', () => {
    const ids = menu.modifierGroups.find((g) => g.id === 'toppings')?.modifierIds;
    // Chicken with the meats; mushroom, bell pepper and garlic close the first page of eleven.
    expect(ids).toEqual([
      ...poster.slice(0, 7),
      'chicken',
      ...poster.slice(7),
      'seasoning',
      'strawberries',
      'cream_cheese',
    ]);
  });

  it.each(['beef', 'green_onion', 'spinach', 'black_beans'])('%s is off the menu', (id) => {
    expect(menu.modifiers.some((m) => m.id === id)).toBe(false);
    expect(menu.modifierGroups.some((g) => g.modifierIds.includes(id))).toBe(false);
  });

  it('every specialty keeps its recipe, and every recipe topping can be taken off', () => {
    const toppings = new Set(menu.modifierGroups.find((g) => g.id === 'toppings')?.modifierIds);
    const sauces = new Set(menu.modifierGroups.find((g) => g.id === 'sauce')?.modifierIds);
    for (const item of menu.items.filter((i) => i.recipe !== undefined)) {
      for (const id of item.recipe?.includedModifierIds ?? [])
        expect(toppings.has(id) || sauces.has(id), `${item.id}: ${id}`).toBe(true);
    }
  });

  it('pesto stays a sauce, priced as a topping', () => {
    expect(menu.modifierGroups.find((g) => g.id === 'sauce')?.modifierIds).toContain('pesto_sauce');
    expect(menu.modifiers.find((m) => m.id === 'pesto_sauce')?.pricesBySize).toEqual({
      personal: 95,
      small: 180,
      medium: 250,
      large: 310,
      xlarge: 370,
    });
  });

  it('poster prices: cheese, each topping, one topping (no price changed)', () => {
    const cheese = menu.items.find((i) => i.id === 'pizza_cheese');
    const sizes = ['personal', 'small', 'medium', 'large', 'xlarge'];
    const base = sizes.map((s) => cheese?.variants.find((v) => v.sizeKey === s)?.priceCents);
    expect(base).toEqual([719, 1159, 1679, 2189, 2669]);
    for (const id of poster) {
      const m = menu.modifiers.find((x) => x.id === id);
      expect(
        sizes.map((s) => m?.pricesBySize[s]),
        id,
      ).toEqual([95, 180, 250, 310, 370]);
    }
    for (const [i, size] of sizes.entries()) {
      const q = run([{ itemId: 'pizza_cheese', variantId: size, modifiers: mods('zucchini') }]);
      if (!q.ok) throw new Error(JSON.stringify(q.errors));
      expect(q.subtotalCents).toBe([814, 1339, 1929, 2499, 3039][i]);
    }
  });
});
