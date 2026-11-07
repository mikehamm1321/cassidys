import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

function menu(): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 825)
    .category('pizza')
    .category('specialty_pizza')
    .category('sides')
    .category('drinks')
    .modifier('original', { name: 'Original crust' })
    .modifier('deep_dish', { name: 'Deep dish', prices: { large: 150 } })
    .group('crust', ['original', 'deep_dish'], { min: 1, max: 1, default: ['original'] })
    .topping('pepperoni', { large: 200, medium: 150 })
    .topping('mushroom', { large: 125, medium: 100 })
    .topping('black_olive', { large: 100, medium: 75 })
    .toppingGroup('toppings', ['pepperoni', 'mushroom', 'black_olive'])
    .pizza('pizza_cheese', {
      name: 'Cheese Pizza',
      prices: { medium: 1299, large: 1599 },
      groups: ['crust', 'toppings'],
    })
    .pizza('pizza_combination', {
      name: 'Combination',
      categoryId: 'specialty_pizza',
      prices: { large: 2199 },
      groups: ['crust', 'toppings'],
      recipe: ['pepperoni', 'mushroom', 'black_olive'],
    })
    .item('breadsticks', { name: 'Breadsticks', categoryId: 'sides', prices: { regular: 599 } })
    .item('soda_2l', { name: '2-Liter Soda', categoryId: 'drinks', prices: { regular: 349 } })
    .item('soda_can', { name: 'Soda Can', categoryId: 'drinks', prices: { regular: 149 } })
    .combo(
      'family_deal',
      2499,
      [
        {
          id: 'pizza',
          name: 'Large 1-topping pizza',
          eligibleItemIds: ['pizza_cheese'],
          eligibleCategoryIds: ['specialty_pizza'],
          sizeKeys: ['large'],
          includedToppingCount: 1,
          upgrades: [{ categoryId: 'specialty_pizza', extraCents: 300 }],
        },
        { id: 'side', name: 'Breadsticks', eligibleItemIds: ['breadsticks'] },
        { id: 'drink', name: '2-Liter', eligibleItemIds: ['soda_2l'] },
      ],
      { name: 'Family Deal' },
    )
    .combo(
      'lunch_special',
      899,
      [
        {
          id: 'pizza',
          name: 'Medium 1-topping',
          eligibleItemIds: ['pizza_cheese'],
          sizeKeys: ['medium'],
          includedToppingCount: 1,
        },
        { id: 'drink', name: 'Can', eligibleItemIds: ['soda_can'] },
      ],
      { name: 'Lunch Special' },
    )
    .combo('bad_deal', 9999, [{ id: 'pizza', name: 'Any pizza', eligibleCategoryIds: ['pizza'] }], {
      name: 'Bad Deal',
      autoSuggest: false,
    })
    .build();
}

function withLunchWindow(m: MenuDocument): MenuDocument {
  const lunch = m.combos.find((c) => c.id === 'lunch_special');
  if (lunch === undefined) throw new Error('no lunch combo');
  lunch.days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
  lunch.startTime = '11:00';
  lunch.endTime = '14:00';
  return m;
}

const saturdayDinner = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00', // Saturday
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const tuesdayLunch = PricingContextSchema.parse({
  ...saturdayDinner,
  at: '2026-11-10T12:30:00-08:00',
});

interface Line {
  lineId: string;
  itemId: string;
  variantId: string;
  modifiers?: { modifierId: string; portion?: string; action?: string }[];
  combo?: { comboId: string; instance: string; slotId: string };
  quantity?: number;
}
const fd = (slotId: string, instance = '1') => ({ comboId: 'family_deal', instance, slotId });
function quote(lines: Line[], m = menu(), ctx = saturdayDinner): QuoteResult {
  return price(CartSchema.parse({ lines }), m, ctx);
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
function withoutCombo({ combo: _combo, ...rest }: Line): Line {
  return rest;
}
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

const familyLines = (extraPizzaMods: Line['modifiers'] = []): Line[] => [
  {
    lineId: 'p',
    itemId: 'pizza_cheese',
    variantId: 'large',
    modifiers: [{ modifierId: 'pepperoni' }, ...extraPizzaMods],
    combo: fd('pizza'),
  },
  { lineId: 's', itemId: 'breadsticks', variantId: 'regular', combo: fd('side') },
  { lineId: 'd', itemId: 'soda_2l', variantId: 'regular', combo: fd('drink') },
];

describe('combos (M2-T08)', () => {
  it('the combo price replaces the covered à la carte prices; the included topping is free', () => {
    const r = ok(quote(familyLines()));
    // à la carte 1599 + 200 + 599 + 349 = 2747; combo 2499 → saving 248
    expect(r.subtotalCents).toBe(2747);
    expect(r.adjustments).toEqual([
      {
        id: 'combo:family_deal:1',
        kind: 'COMBO',
        label: 'Family Deal',
        cents: -248,
        lineIds: ['p', 's', 'd'],
        requiresManager: false,
      },
    ]);
    expect(r.discountCents).toBe(248);
    expect(r.lines.reduce((s, l) => s + l.taxableCents, 0)).toBe(2499);
    expect(r.lines.reduce((s, l) => s + l.discountCents, 0)).toBe(248);
    // 8.25% of 2499 = 206.17 → 206
    expect(r.taxCents).toBe(206);
    expect(r.totalCents).toBe(2499 + 206);
    expect(r.explanation).toContain('Family Deal −$2.48');
    expect(r.explanation).toContain('Subtotal $24.99');
    expect(r.suggestions).toEqual([]);
  });

  it('toppings beyond the included count and non-topping extras stay charged', () => {
    const r = ok(quote(familyLines([{ modifierId: 'mushroom' }, { modifierId: 'deep_dish' }])));
    // covered: 1599 + first topping 200 + 599 + 349 = 2747 → saving 248; extras 125 + 150 charged
    expect(r.discountCents).toBe(248);
    expect(r.subtotalCents - r.discountCents).toBe(2499 + 125 + 150);
  });

  it('half toppings use up the allowance in halves', () => {
    const r = ok(
      quote([
        {
          lineId: 'p',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [
            { modifierId: 'pepperoni', portion: 'LEFT' },
            { modifierId: 'mushroom', portion: 'RIGHT' },
          ],
          combo: fd('pizza'),
        },
        { lineId: 's', itemId: 'breadsticks', variantId: 'regular', combo: fd('side') },
        { lineId: 'd', itemId: 'soda_2l', variantId: 'regular', combo: fd('drink') },
      ]),
    );
    // 100 + 63 both covered by the one-topping allowance
    expect(r.subtotalCents - r.discountCents).toBe(2499);
  });

  it('a specialty in the pizza slot triggers the category upgrade', () => {
    const r = ok(
      quote([
        { lineId: 'p', itemId: 'pizza_combination', variantId: 'large', combo: fd('pizza') },
        { lineId: 's', itemId: 'breadsticks', variantId: 'regular', combo: fd('side') },
        { lineId: 'd', itemId: 'soda_2l', variantId: 'regular', combo: fd('drink') },
      ]),
    );
    // covered 2199 + 599 + 349 = 3147; combo 2499 + 300 upgrade = 2799 → saving 348
    expect(r.adjustments[0]).toMatchObject({ label: 'Family Deal (incl. upgrades)', cents: -348 });
    expect(r.subtotalCents - r.discountCents).toBe(2799);
  });

  it('two instances of the same combo are priced independently', () => {
    const r = ok(
      quote([
        ...familyLines(),
        ...familyLines().map((l) => ({
          ...l,
          lineId: `${l.lineId}2`,
          combo: fd(l.combo?.slotId ?? '', '2'),
        })),
      ]),
    );
    expect(r.adjustments.map((a) => a.id)).toEqual(['combo:family_deal:1', 'combo:family_deal:2']);
    expect(r.discountCents).toBe(496);
  });

  it('a combo that saves nothing is priced à la carte with a warning', () => {
    const r = ok(
      quote([
        {
          lineId: 'p',
          itemId: 'pizza_cheese',
          variantId: 'large',
          combo: { comboId: 'bad_deal', instance: '1', slotId: 'pizza' },
        },
      ]),
    );
    expect(r.adjustments).toEqual([]);
    expect(r.warnings[0]).toMatch(/Bad Deal does not save anything/);
  });

  it('suggests combos the cart qualifies for, with the saving, and only when it saves', () => {
    const r = ok(quote(familyLines().map(withoutCombo)));
    expect(r.suggestions).toEqual([
      { comboId: 'family_deal', name: 'Family Deal', savesCents: 248, lineIds: ['p', 's', 'd'] },
    ]);
    const partial = ok(quote([{ lineId: 'p', itemId: 'pizza_cheese', variantId: 'large' }]));
    expect(partial.suggestions).toEqual([]);
  });

  it('honours combo day/time windows for both validation and suggestions', () => {
    const m = withLunchWindow(menu());
    const lunchLines: Line[] = [
      {
        lineId: 'p',
        itemId: 'pizza_cheese',
        variantId: 'medium',
        modifiers: [{ modifierId: 'pepperoni' }],
        combo: { comboId: 'lunch_special', instance: '1', slotId: 'pizza' },
      },
      {
        lineId: 'd',
        itemId: 'soda_can',
        variantId: 'regular',
        combo: { comboId: 'lunch_special', instance: '1', slotId: 'drink' },
      },
    ];
    expect(errs(quote(lunchLines, m, saturdayDinner))).toEqual([
      'COMBO_INVALID: Lunch Special is only offered Mon/Tue/Wed/Thu/Fri 11:00–14:00',
    ]);
    const r = ok(quote(lunchLines, m, tuesdayLunch));
    expect(r.subtotalCents - r.discountCents).toBe(899); // 1299 + 150 + 149 = 1598 covered
    const suggested = ok(quote(lunchLines.map(withoutCombo), m, tuesdayLunch));
    expect(suggested.suggestions.map((s) => s.comboId)).toEqual(['lunch_special']);
    expect(ok(quote(lunchLines.map(withoutCombo), m, saturdayDinner)).suggestions).toEqual([]);
  });

  it('rejects malformed combos with precise messages', () => {
    const base = familyLines();
    expect(
      errs(quote([{ ...base[0]!, combo: { comboId: 'nope', instance: '1', slotId: 'pizza' } }]))[0],
    ).toMatch(/^COMBO_INVALID: "nope" is not a combo/);
    expect(errs(quote([{ ...base[0]!, combo: fd('dessert') }]))[0]).toMatch(
      /has no "dessert" slot/,
    );
    expect(errs(quote([{ ...base[0]!, variantId: 'medium' }, base[1]!, base[2]!]))[0]).toMatch(
      /Medium Cheese Pizza does not fit the "Large 1-topping pizza" slot/,
    );
    expect(errs(quote([base[0]!, base[1]!]))[0]).toBe(
      'COMBO_INVALID: Family Deal is missing: 2-Liter',
    );
    expect(errs(quote([...base, { ...base[2]!, lineId: 'd2' }]))[0]).toMatch(
      /already has its "2-Liter" slot filled/,
    );
    expect(errs(quote([{ ...base[0]!, quantity: 2 }, base[1]!, base[2]!]))[0]).toMatch(/one each/);
  });
});
