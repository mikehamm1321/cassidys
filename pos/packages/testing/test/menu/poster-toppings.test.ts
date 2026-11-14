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
});
