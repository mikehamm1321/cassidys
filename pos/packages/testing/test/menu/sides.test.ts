import { describe, expect, it } from 'vitest';
import { cassidysMenu } from '../../src/menu/index';

/**
 * Owner, 2026-11-14: "we don't do slices remove that from the menu if it is still there, same
 * for fried mushrooms, fries, bottled water, coffee, milk. ranch is $0.75, chips $1, jalapeno
 * $0.75, same for bbq and anchovies."
 */
const menu = cassidysMenu();

const SIDES = [
  ['sd_ranch', 'Ranch', 75],
  ['sd_chips', 'Chips', 100],
  ['sd_jalapenos', 'Jalapeños', 75],
  ['sd_bbq_sauce', 'BBQ Sauce', 75],
  ['sd_anchovies', 'Anchovies', 75],
] as const;

describe('the Sides category', () => {
  it('is five one-size items at the owner’s prices', () => {
    const category = menu.categories.find((c) => c.id === 'sides');
    // Q-78 (owner 2026-11-22): sides are added up front, never on a kitchen ticket.
    expect(category).toMatchObject({ name: 'Sides', kitchenStation: 'none' });
    const items = menu.items.filter((i) => i.categoryId === 'sides');
    expect(items.map((i) => [i.id, i.name, i.variants.map((v) => v.priceCents)])).toEqual(
      SIDES.map(([id, name, cents]) => [id, name, [cents]]),
    );
    for (const item of items) {
      expect(item.kind).toBe('STANDARD');
      expect(item.variants).toHaveLength(1);
      expect(item.modifierGroupIds).toEqual([]);
      expect(item.taxCategoryId).toBe('prepared_food');
    }
  });

  it('leaves the sandwich chips choice and the pizza toppings as they were', () => {
    const modifier = (id: string) => menu.modifiers.find((m) => m.id === id);
    expect(modifier('side_chips')).toMatchObject({ name: 'Chips' });
    expect(modifier('side_chips')?.defaultPriceCents ?? 0).toBe(0);
    expect(modifier('ranch_dressing')?.defaultPriceCents ?? 0).toBe(0);
    expect(modifier('anchovies')?.pricesBySize).toMatchObject({ large: 310 });
    expect(modifier('jalapeno')?.pricesBySize).toMatchObject({ large: 310 });
  });

  it('does not change the free ranch rule: it grants ranch with pizza and wings, not with a Ranch side', () => {
    const rule = menu.complimentary.find((r) => r.id === 'ranch');
    expect(rule?.itemId).toBeUndefined();
    const selected = rule?.grants.flatMap((g) => [
      ...g.selector.itemIds,
      ...g.selector.categoryIds,
    ]);
    expect(selected).not.toContain('sides');
    expect(selected).not.toContain('sd_ranch');
  });
});

describe('what Cassidy’s does not sell', () => {
  // Owner, 2026-11-14: not on the menu, and not to come back unnoticed.
  const NOT_SOLD =
    /\bslices?\b|\bby the slice\b|fried mushrooms?|\bfries\b|\bfrench fries\b|bottled water|\bwater\b|\bcoffee\b|\bmilk\b/i;

  it('has no slices, fried mushrooms, fries, bottled water, coffee or milk', () => {
    const named = [
      ...menu.categories.map((c) => [c.id, c.name]),
      ...menu.items.flatMap((i) => [[i.id, i.name], ...i.variants.map((v) => [v.id, v.name])]),
      ...menu.modifierGroups.map((g) => [g.id, g.name]),
      ...menu.modifiers.map((m) => [m.id, m.name]),
    ].flat();
    expect(named.filter((n) => NOT_SOLD.test(n))).toEqual([]);
  });

  it('has no description that offers them', () => {
    const text = menu.items.map((i) => i.description ?? '');
    expect(text.filter((t) => NOT_SOLD.test(t))).toEqual([]);
  });
});
