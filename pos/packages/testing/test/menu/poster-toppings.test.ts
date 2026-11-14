import { describe, expect, it } from 'vitest';
import { cassidysMenuInput } from '../../src/menu/index';

/**
 * Owner, 2026-11-13: "use this menu pdf for the actual ingredient list we offer" (the Create
 * Your Own poster, the same list as cassidyspizza.com/full-menu). Pesto is a sauce here.
 */
const POSTER = [
  'salami',
  'pepperoni',
  'sausage',
  'linguica',
  'ham',
  'anchovies',
  'bacon',
  'garlic',
  'chorizo',
  'zucchini',
  'artichoke_hearts',
  'bell_pepper',
  'jalapeno',
  'mushroom',
  'black_olives',
  'pineapple',
  'tomatoes',
  'white_onion',
  'red_onion',
];
/** Not on the poster, kept on pizzas because a specialty includes them. */
const SPECIALTY_ONLY = ['chicken', 'seasoning', 'strawberries', 'cream_cheese'];
const NOT_SERVED = ['beef', 'green_onion', 'spinach', 'black_beans'];

const menu = cassidysMenuInput();
const group = (id: string) => {
  const found = menu.modifierGroups.find((g) => g.id === id);
  if (found === undefined) throw new Error(`no group ${id}`);
  return found;
};

describe("the toppings Cassidy's serves (the poster)", () => {
  it('the Pizza Sandwich offers exactly the poster toppings, up to three', () => {
    const toppings = group('pizza_sandwich_toppings');
    expect([...toppings.modifierIds].sort()).toEqual([...POSTER].sort());
    expect(toppings.maxSelect).toBe(3);
  });

  it('a pizza offers the poster toppings plus what the specialties include, nothing else', () => {
    expect([...group('toppings').modifierIds].sort()).toEqual(
      [...POSTER, ...SPECIALTY_ONLY].sort(),
    );
  });

  it('nothing from the old menu that the shop does not serve is left anywhere', () => {
    const everywhere = [
      ...menu.modifiers.map((m) => m.id),
      ...menu.modifierGroups.flatMap((g) => g.modifierIds),
      ...menu.items.flatMap((i) => i.recipe?.includedModifierIds ?? []),
    ];
    for (const id of NOT_SERVED) expect(everywhere).not.toContain(id);
  });

  it('pesto stays a sauce priced like a topping', () => {
    expect(group('sauce').modifierIds).toContain('pesto_sauce');
  });

  it('a sandwich asks cheese, side, dressing only with the salad, then extras', () => {
    const sandwich = menu.items.find((i) => i.id === 'sandwich_ham');
    const asked = (sandwich?.modifierGroupIds ?? [])
      .map(group)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    expect(asked.map((g) => g.id)).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
    ]);
    const dressing = group('sandwich_salad_dressing');
    expect(dressing.minSelect).toBe(1);
    expect(dressing.requiresModifierIds).toEqual(['side_salad']);
  });

  // Owner, 2026-11-14: "The sandwich meats: pastrami, salami, ham, turkey. Also put a button
  // for pepperoni."
  it('the extras end with the four sandwich meats and pepperoni, free, printed as ADD …', () => {
    const extras = group('sandwich_extras');
    expect(extras.modifierIds).toEqual([
      'sw_extra_cheese',
      'sw_onion',
      'sw_red_onion',
      'sw_jalapeno',
      'sw_add_pastrami',
      'sw_add_salami',
      'sw_add_ham',
      'sw_add_turkey',
      'sw_add_pepperoni',
    ]);
    expect(extras.minSelect).toBe(0);
    expect(extras.maxSelect).toBeNull();
    const meats = [
      ['sw_add_pastrami', 'Pastrami', 'ADD PASTRAMI'],
      ['sw_add_salami', 'Salami', 'ADD SALAMI'],
      ['sw_add_ham', 'Ham', 'ADD HAM'],
      ['sw_add_turkey', 'Turkey', 'ADD TURKEY'],
      ['sw_add_pepperoni', 'Pepperoni', 'ADD PEPPERONI'],
    ] as const;
    for (const [id, name, printLabel] of meats) {
      const m = menu.modifiers.find((x) => x.id === id);
      expect(m, id).toMatchObject({ name, printLabel, countsAsTopping: false });
      // No price was named (H-MONEY-POLICY): free like the other extras (Q-28).
      expect(m?.pricesBySize, id).toBeUndefined();
      expect(m?.defaultPriceCents, id).toBeUndefined();
    }
  });

  it('the meat sandwiches all ask the extras; the Pizza Sandwich keeps its toppings only', () => {
    for (const id of [
      'sandwich_pastrami',
      'sandwich_salami',
      'sandwich_ham',
      'sandwich_turkey',
      'sandwich_combo',
    ])
      expect(menu.items.find((i) => i.id === id)?.modifierGroupIds, id).toContain(
        'sandwich_extras',
      );
    const pizzaSandwich = menu.items.find((i) => i.id === 'sandwich_pizza');
    expect(pizzaSandwich?.modifierGroupIds).not.toContain('sandwich_extras');
    for (const g of pizzaSandwich?.modifierGroupIds ?? [])
      expect(
        group(g).modifierIds.some((m) => m.startsWith('sw_add_')),
        g,
      ).toBe(false);
  });
});
