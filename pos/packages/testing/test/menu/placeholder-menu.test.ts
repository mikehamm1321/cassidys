import { MenuDocumentSchema } from '@cassidys/contracts';
import { describe, expect, it } from 'vitest';
import {
  PLACEHOLDER_SPECIALTY_IDS,
  placeholderMenu,
  placeholderMenuInput,
} from '../../src/menu/index';

const PIZZA_SIZE_KEYS = ['small', 'medium', 'large', 'xlarge'];

function issuesOf(doc: unknown): string[] {
  const r = MenuDocumentSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('placeholderMenu', () => {
  const menu = placeholderMenu();
  const toppingsGroup = menu.modifierGroups.find((g) => g.id === 'toppings')!;
  const toppingIds = new Set(toppingsGroup.modifierIds);

  it('parses with zero issues and is labeled placeholder', () => {
    expect(issuesOf(placeholderMenuInput())).toEqual([]);
    expect(menu.status).toBe('placeholder');
    expect(menu.schemaVersion).toBe(1);
    expect(menu.currency).toBe('USD');
  });

  it('has exactly 20 toppings in the toppings group, all portionable and counted', () => {
    expect(toppingsGroup.modifierIds).toHaveLength(20);
    expect(toppingIds.size).toBe(20);
    expect(toppingsGroup.portionable).toBe(true);
    expect(toppingsGroup.minSelect).toBe(0);
    expect(toppingsGroup.maxSelect).toBeNull();
    for (const id of toppingIds) {
      const m = menu.modifiers.find((x) => x.id === id)!;
      expect(m.allowsPortions, id).toBe(true);
      expect(m.countsAsTopping, id).toBe(true);
    }
  });

  it('prices every topping for all four pizza size keys, premium tiers higher', () => {
    const priceOf = (id: string, size: string): number =>
      menu.modifiers.find((x) => x.id === id)!.pricesBySize[size]!;
    for (const id of toppingIds) {
      const m = menu.modifiers.find((x) => x.id === id)!;
      expect(Object.keys(m.pricesBySize).sort(), id).toEqual([...PIZZA_SIZE_KEYS].sort());
    }
    for (const size of PIZZA_SIZE_KEYS) {
      expect(priceOf('chicken', size)).toBeGreaterThan(priceOf('pepperoni', size));
      expect(priceOf('artichoke', size)).toBeGreaterThan(priceOf('chicken', size));
    }
    expect(menu.modifiers.find((x) => x.id === 'artichoke')!.tier).toBe('C');
    expect(menu.modifiers.find((x) => x.id === 'feta')!.tier).toBe('B');
  });

  it('gives a handful of toppings a print label', () => {
    const labeled = [...toppingIds].filter(
      (id) => menu.modifiers.find((x) => x.id === id)!.printLabel !== undefined,
    );
    expect(labeled.length).toBeGreaterThanOrEqual(4);
    expect(labeled.length).toBeLessThanOrEqual(6);
    expect(menu.modifiers.find((x) => x.id === 'extra_cheese')!.printLabel).toBe('XTRA CHZ');
  });

  it('has a build-your-own pizza with the four size keys and a gluten-free medium', () => {
    const cheese = menu.items.find((i) => i.id === 'pizza_cheese')!;
    expect(cheese.kind).toBe('PIZZA');
    expect(cheese.recipe).toBeUndefined();
    expect(cheese.variants.map((v) => v.sizeKey)).toEqual(PIZZA_SIZE_KEYS);
    expect(cheese.variants.map((v) => v.id)).toEqual(PIZZA_SIZE_KEYS);
    expect(cheese.modifierGroupIds).toEqual(['crust', 'sauce', 'toppings', 'bake', 'cut']);

    const gf = menu.items.find((i) => i.id === 'pizza_cheese_gf')!;
    expect(gf.kind).toBe('PIZZA');
    expect(gf.variants).toHaveLength(1);
    expect(gf.variants[0]!.sizeKey).toBe('medium');
  });

  it('has 6 specialty pizzas with recipes drawn from the toppings group', () => {
    const specialties = menu.items.filter((i) => i.kind === 'PIZZA' && i.recipe !== undefined);
    expect(specialties).toHaveLength(6);
    expect(specialties.map((s) => s.id)).toEqual([...PLACEHOLDER_SPECIALTY_IDS]);
    const cheese = menu.items.find((i) => i.id === 'pizza_cheese')!;
    for (const s of specialties) {
      expect(s.categoryId, s.id).toBe('specialty_pizza');
      expect(
        s.variants.map((v) => v.sizeKey),
        s.id,
      ).toEqual(PIZZA_SIZE_KEYS);
      expect(s.modifierGroupIds, s.id).toEqual(
        expect.arrayContaining(['toppings', 'crust', 'sauce', 'bake', 'cut']),
      );
      const included = s.recipe!.includedModifierIds;
      expect(included.length, s.id).toBeGreaterThanOrEqual(3);
      expect(included.length, s.id).toBeLessThanOrEqual(6);
      for (const m of included) expect(toppingIds.has(m), `${s.id}: ${m}`).toBe(true);
      // Each specialty size costs more than the plain pizza of the same size.
      s.variants.forEach((v, i) => {
        expect(v.priceCents, `${s.id} ${v.id}`).toBeGreaterThan(cheese.variants[i]!.priceCents);
      });
    }
  });

  it('has single-select crust and sauce groups with defaults, and optional bake and cut', () => {
    const byId = new Map(menu.modifierGroups.map((g) => [g.id, g]));
    expect(byId.get('crust')).toMatchObject({
      minSelect: 1,
      maxSelect: 1,
      defaultModifierIds: ['crust_original'],
    });
    expect(byId.get('sauce')).toMatchObject({
      minSelect: 1,
      maxSelect: 1,
      defaultModifierIds: ['sauce_red'],
    });
    expect(byId.get('bake')).toMatchObject({ minSelect: 0, maxSelect: 1 });
    expect(byId.get('cut')).toMatchObject({ minSelect: 0, maxSelect: 1 });
    const deepDish = menu.modifiers.find((m) => m.id === 'crust_deep_dish')!;
    expect(deepDish.pricesBySize).toEqual({ large: 150, xlarge: 150 });
    expect(deepDish.defaultPriceCents).toBe(0);
  });

  it('has wings, salads, sides and drinks with the expected sizes and tax categories', () => {
    const wings = menu.items.find((i) => i.id === 'wings')!;
    expect(wings.variants.map((v) => v.sizeKey)).toEqual(['six', 'twelve', 'twentyfour']);
    expect(wings.modifierGroupIds).toEqual(['wing_sauce', 'wing_extras']);
    expect(menu.modifiers.find((m) => m.id === 'side_ranch')!.pricesBySize).toEqual({
      six: 75,
      twelve: 125,
      twentyfour: 200,
    });

    const salads = menu.items.filter((i) => i.categoryId === 'salads');
    expect(salads).toHaveLength(2);
    for (const s of salads) expect(s.variants.map((v) => v.sizeKey)).toEqual(['small', 'large']);

    const sides = menu.items.filter((i) => i.categoryId === 'sides').map((i) => i.id);
    expect(sides).toEqual(['breadsticks', 'garlic_knots', 'cheesy_bread']);

    const drinks = menu.items.filter((i) => i.categoryId === 'drinks');
    expect(drinks.map((d) => d.id)).toEqual(['soda_can', 'soda_2l', 'bottled_water']);
    for (const d of drinks) {
      expect(d.taxCategoryId, d.id).toBe('beverage');
      expect(
        d.variants.map((v) => v.sizeKey),
        d.id,
      ).toEqual(['regular']);
    }
  });

  it('has at least 3 combos, including the family deal with a specialty upgrade', () => {
    expect(menu.combos.length).toBeGreaterThanOrEqual(3);
    expect(menu.combos.map((c) => c.id)).toEqual(
      expect.arrayContaining(['family_deal', 'two_mediums', 'lunch_special']),
    );
    const family = menu.combos.find((c) => c.id === 'family_deal')!;
    const pizzaSlot = family.slots.find((s) => s.id === 'pizza')!;
    expect(pizzaSlot.sizeKeys).toEqual(['large']);
    expect(pizzaSlot.includedToppingCount).toBe(1);
    expect(pizzaSlot.upgrades.map((u) => u.itemId).sort()).toEqual(
      [...PLACEHOLDER_SPECIALTY_IDS].sort(),
    );
    for (const u of pizzaSlot.upgrades) expect(u.extraCents).toBe(300);
    expect(family.slots.map((s) => s.id)).toEqual(['pizza', 'side', 'drink']);
  });

  it('has at least 5 coupons with exactly one automatic line deal', () => {
    expect(menu.coupons.length).toBeGreaterThanOrEqual(5);
    expect(menu.coupons.map((c) => c.code)).toEqual(
      expect.arrayContaining(['SAVE5', 'TENOFF', 'BOGO50', 'FREEDELIV', 'FREEKNOTS']),
    );
    const automatic = menu.coupons.filter((c) => c.automatic);
    expect(automatic).toHaveLength(1);
    expect(automatic[0]).toMatchObject({
      code: 'MONDAYMED',
      type: 'PERCENT',
      percentBps: 1500,
      days: ['MON'],
    });
    const types = new Set(menu.coupons.map((c) => c.type));
    expect([...types].sort()).toEqual(['BOGO', 'FIXED', 'FREE_DELIVERY', 'FREE_ITEM', 'PERCENT']);
    expect(menu.coupons.find((c) => c.code === 'FREEKNOTS')).toMatchObject({
      type: 'FREE_ITEM',
      freeItemId: 'garlic_knots',
      minSubtotalCents: 3500,
      automatic: false,
    });
    expect(menu.coupons.find((c) => c.code === 'FREEDELIV')).toMatchObject({
      minSubtotalCents: 3000,
      fulfillmentTypes: ['DELIVERY'],
    });
  });

  it('has a lunch price rule, weekly hours and two delivery zones', () => {
    expect(menu.priceRules).toHaveLength(1);
    expect(menu.priceRules[0]).toMatchObject({
      id: 'lunch_small',
      days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      startTime: '11:00',
      endTime: '14:00',
      overrides: [{ itemId: 'pizza_cheese', variantId: 'small', priceCents: 799 }],
    });
    expect(Object.keys(menu.hours).sort()).toEqual(
      ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].sort(),
    );
    expect(menu.hours.FRI).toEqual([{ open: '11:00', close: '23:30' }]);
    expect(menu.hours.SUN).toEqual([{ open: '12:00', close: '21:00' }]);
    expect(menu.delivery.feeTaxable).toBe(false);
    expect(menu.delivery.zones.map((z) => [z.id, z.feeCents, z.minimumSubtotalCents])).toEqual([
      ['zone_a', 300, 1500],
      ['zone_b', 500, 2000],
    ]);
  });

  it('leaves policies at the schema defaults and tax at 0 bps', () => {
    expect(placeholderMenuInput().policies).toBeUndefined();
    expect(menu.policies.halfAndHalfPricing).toBe('HIGHER_HALF');
    expect(menu.policies.halfPortionFactor).toEqual({ numerator: 1, denominator: 2 });
    for (const t of menu.taxCategories) expect(t.rateBps, t.id).toBe(0);
  });

  it('returns a fresh object on every call and honours the location id', () => {
    const a = placeholderMenuInput();
    const b = placeholderMenuInput();
    expect(a).not.toBe(b);
    expect(a).toEqual(b);
    expect(a.items).not.toBe(b.items);
    expect(a.modifiers[0]).not.toBe(b.modifiers[0]);
    a.items[0]!.name = 'mutated';
    expect(b.items[0]!.name).not.toBe('mutated');

    expect(placeholderMenu()).not.toBe(placeholderMenu());
    expect(placeholderMenu().locationId).toBe('loc_placeholder');
    expect(placeholderMenu('loc_x').locationId).toBe('loc_x');
  });
});
