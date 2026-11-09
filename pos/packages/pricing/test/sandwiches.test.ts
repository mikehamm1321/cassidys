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
    const q = run([
      {
        itemId: 'sandwich_turkey',
        variantId: 'regular',
        modifiers: mods('side_salad', 'sw_swiss', 'sw_extra_cheese'),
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
