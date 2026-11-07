import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type MenuDocumentInput,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { price } from '../src/index';

/** Tiny menu until the placeholder fixture (M2-T02) lands; tax 8.25% on food to exercise rounding. */
function menu(
  overrides: Partial<MenuDocumentInput> = {},
): ReturnType<typeof MenuDocumentSchema.parse> {
  const input: MenuDocumentInput = {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [
      { id: 'food', name: 'Prepared food', rateBps: 825 },
      { id: 'drink', name: 'Beverage', rateBps: 0 },
    ],
    categories: [
      { id: 'pizza', name: 'Pizza', sortOrder: 1 },
      { id: 'drinks', name: 'Drinks', sortOrder: 2 },
    ],
    items: [
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Cheese Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [
          { id: 'medium', sizeKey: 'medium', name: 'Medium', priceCents: 1299 },
          { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1599 },
        ],
        modifierGroupIds: ['crust', 'toppings'],
      },
      {
        id: 'soda',
        categoryId: 'drinks',
        name: 'Soda',
        kind: 'STANDARD',
        taxCategoryId: 'drink',
        variants: [{ id: 'can', sizeKey: 'can', name: 'Can', priceCents: 149 }],
        modifierGroupIds: ['flavor'],
      },
      {
        id: 'secret_pizza',
        categoryId: 'pizza',
        name: 'Web-only Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1999 }],
        channels: ['WEB'],
      },
      {
        id: 'eightysixed',
        categoryId: 'pizza',
        name: 'Out of Stock Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1999 }],
        available: false,
      },
    ],
    modifierGroups: [
      {
        id: 'crust',
        name: 'Crust',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['original'],
        modifierIds: ['original', 'deep_dish'],
      },
      {
        id: 'toppings',
        name: 'Toppings',
        modifierIds: ['pepperoni', 'mushroom', 'truffle'],
        portionable: true,
      },
      { id: 'flavor', name: 'Flavor', minSelect: 1, maxSelect: 1, modifierIds: ['cola', 'lemon'] },
    ],
    modifiers: [
      { id: 'original', name: 'Original crust' },
      { id: 'deep_dish', name: 'Deep dish', pricesBySize: { medium: 100, large: 150 } },
      {
        id: 'pepperoni',
        name: 'Pepperoni',
        pricesBySize: { medium: 150, large: 200 },
        allowsPortions: true,
        countsAsTopping: true,
        printLabel: 'PEPP',
      },
      {
        id: 'mushroom',
        name: 'Mushroom',
        defaultPriceCents: 125,
        allowsPortions: true,
        countsAsTopping: true,
      },
      { id: 'truffle', name: 'Truffle', defaultPriceCents: 500, available: false },
      { id: 'cola', name: 'Cola' },
      { id: 'lemon', name: 'Lemon-lime' },
    ],
    ...overrides,
  };
  return MenuDocumentSchema.parse(input);
}

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

function quote(cart: unknown, m = menu(), c = ctx): QuoteResult {
  return price(CartSchema.parse(cart), m, c);
}
function ok(result: QuoteResult): QuoteOk {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  return result;
}
function codes(result: QuoteResult): string[] {
  return result.ok ? [] : result.errors.map((e) => e.code);
}

describe('pricing engine core (M2-T03)', () => {
  it('prices base variant × quantity with group defaults and per-category tax', () => {
    const r = ok(
      quote({
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 2 },
          { lineId: 'b', itemId: 'soda', variantId: 'can', modifiers: [{ modifierId: 'cola' }] },
        ],
      }),
    );
    expect(r.lines.map((l) => [l.lineId, l.unitCents, l.extendedCents])).toEqual([
      ['a', 1599, 3198],
      ['b', 149, 149],
    ]);
    // Default crust is applied, free, and marked as default.
    expect(r.lines[0]?.components).toEqual([
      { kind: 'BASE', label: 'Cheese Pizza (Large)', cents: 1599 },
      {
        kind: 'MODIFIER',
        label: 'Original crust (default)',
        cents: 0,
        modifierId: 'original',
        portion: 'WHOLE',
        action: 'ADD',
      },
    ]);
    expect(r.subtotalCents).toBe(3347);
    // 8.25% of 3198 = 263.835 → 264 (half-up); beverage 0%.
    expect(r.taxes).toEqual([
      { taxCategoryId: 'drink', rateBps: 0, taxableCents: 149, taxCents: 0 },
      { taxCategoryId: 'food', rateBps: 825, taxableCents: 3198, taxCents: 264 },
    ]);
    expect(r.taxCents).toBe(264);
    expect(r.totalCents).toBe(3611);
    expect(r.discountCents).toBe(0);
    expect(r.explanation).toEqual([
      '2 × Large Cheese Pizza $31.98',
      '  Original crust (default) no charge',
      'Can Soda $1.49',
      '  Cola no charge',
      'Subtotal $33.47',
      'Tax (Prepared food 8.25%) $2.64',
      'Total $36.11',
    ]);
    expect(r.warnings).toEqual(['Menu prices are placeholders (not yet verified by the owner)']);
  });

  it('prices whole-pizza ADD modifiers by size, honours quantity, and builds the kitchen snapshot', () => {
    const r = ok(
      quote({
        lines: [
          {
            itemId: 'pizza_cheese',
            variantId: 'medium',
            modifiers: [
              { modifierId: 'deep_dish' },
              { modifierId: 'pepperoni', quantity: 2 },
              { modifierId: 'mushroom' },
            ],
            note: 'well done',
          },
        ],
      }),
    );
    const line = r.lines[0]!;
    expect(line.lineId).toBe('line-1');
    // 1299 + deep dish 100 (explicit, replaces default crust) + 2 × pepperoni 150 + mushroom 125 (flat)
    expect(line.unitCents).toBe(1299 + 100 + 300 + 125);
    expect(line.components.filter((c) => c.modifierId === 'original')).toHaveLength(0);
    expect(line.kitchen).toEqual({
      name: 'Medium Cheese Pizza',
      modifiers: [
        { label: 'Deep dish', portion: 'WHOLE', action: 'ADD' },
        { label: 'PEPP', portion: 'WHOLE', action: 'ADD' },
        { label: 'Mushroom', portion: 'WHOLE', action: 'ADD' },
      ],
      note: 'well done',
    });
  });

  it('REMOVE of a default prints as NO … and costs nothing', () => {
    const r = ok(
      quote({
        lines: [
          {
            itemId: 'pizza_cheese',
            variantId: 'large',
            modifiers: [{ modifierId: 'original', action: 'REMOVE' }, { modifierId: 'deep_dish' }],
          },
        ],
      }),
    );
    expect(r.lines[0]?.kitchen.modifiers).toEqual([
      { label: 'Deep dish', portion: 'WHOLE', action: 'ADD' },
      { label: 'NO ORIGINAL CRUST', portion: 'WHOLE', action: 'REMOVE' },
    ]);
    expect(r.lines[0]?.unitCents).toBe(1599 + 150);
  });

  it('collects every error across lines instead of stopping at the first', () => {
    const r = quote({
      lines: [
        { lineId: 'x1', itemId: 'pizza_chees', variantId: 'large' },
        { lineId: 'x2', itemId: 'pizza_cheese', variantId: 'xl' },
        { lineId: 'x3', itemId: 'eightysixed', variantId: 'large' },
        { lineId: 'x4', itemId: 'secret_pizza', variantId: 'large' },
        { lineId: 'x5', itemId: 'soda', variantId: 'can' },
        {
          lineId: 'x6',
          itemId: 'soda',
          variantId: 'can',
          modifiers: [{ modifierId: 'cola' }, { modifierId: 'lemon' }],
        },
        {
          lineId: 'x7',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'cola' }],
        },
        {
          lineId: 'x8',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'truffle' }],
        },
        {
          lineId: 'x9',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'peperoni' }],
        },
      ],
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const byLine = new Map(r.errors.map((e) => [e.lineId, e]));
    expect(byLine.get('x1')).toMatchObject({ code: 'ITEM_UNKNOWN', path: 'lines.0.itemId' });
    expect(byLine.get('x1')?.suggestions[0]).toBe('pizza_cheese');
    expect(byLine.get('x2')).toMatchObject({
      code: 'VARIANT_UNKNOWN',
      suggestions: ['medium', 'large'],
    });
    expect(byLine.get('x3')?.code).toBe('ITEM_UNAVAILABLE');
    expect(byLine.get('x4')?.code).toBe('ITEM_NOT_ON_CHANNEL');
    expect(byLine.get('x5')).toMatchObject({
      code: 'REQUIRED_GROUP_MISSING',
      suggestions: ['cola', 'lemon'],
    });
    expect(byLine.get('x6')?.code).toBe('MAX_SELECTIONS_EXCEEDED');
    expect(byLine.get('x7')?.code).toBe('MODIFIER_NOT_ALLOWED');
    expect(byLine.get('x8')?.code).toBe('MODIFIER_UNAVAILABLE');
    expect(byLine.get('x9')?.code).toBe('MODIFIER_UNKNOWN');
    expect(byLine.get('x9')?.suggestions[0]).toBe('pepperoni');
    expect(r.errors).toHaveLength(9);
  });

  it('allows web-only items on the WEB channel', () => {
    const web = PricingContextSchema.parse({ ...ctx, channel: 'WEB' });
    expect(
      ok(quote({ lines: [{ itemId: 'secret_pizza', variantId: 'large' }] }, menu(), web))
        .totalCents,
    ).toBe(1999 + 165);
  });

  it('rejects not-yet-supported shapes with pointers to the task that adds them', () => {
    const r = quote({
      lines: [
        {
          lineId: 'p',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'pepperoni', portion: 'LEFT' }],
        },
        {
          lineId: 'e',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'pepperoni', action: 'EXTRA' }],
        },
        {
          lineId: 'r',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'pepperoni', action: 'REMOVE' }],
        },
        {
          lineId: 'h',
          itemId: 'pizza_cheese',
          variantId: 'large',
          halves: { LEFT: { itemId: 'pizza_cheese' }, RIGHT: { itemId: 'pizza_cheese' } },
        },
        {
          lineId: 'c',
          itemId: 'pizza_cheese',
          variantId: 'large',
          combo: { comboId: 'x', instance: '1', slotId: 's' },
        },
      ],
    });
    expect(codes(r)).toEqual([
      'INVALID_PORTION',
      'INVALID_ACTION',
      'INVALID_ACTION',
      'HALF_AND_HALF_INVALID',
      'COMBO_INVALID',
    ]);
    if (!r.ok) expect(r.errors[2]?.message).toMatch(/nothing to remove/);
  });

  it('reports an empty menu', () => {
    expect(
      codes(
        quote(
          { lines: [{ itemId: 'x', variantId: 'y' }] },
          menu({ items: [], modifierGroups: [], modifiers: [] }),
        ),
      ),
    ).toEqual(['MENU_EMPTY']);
  });

  it('an empty cart prices to zero', () => {
    const r = ok(quote({ lines: [] }));
    expect(r.totalCents).toBe(0);
    expect(r.explanation).toEqual(['Subtotal $0.00', 'Total $0.00']);
  });

  it('is deterministic and does not mutate its inputs', () => {
    const cart = CartSchema.parse({
      lines: [
        { itemId: 'pizza_cheese', variantId: 'large', modifiers: [{ modifierId: 'pepperoni' }] },
      ],
    });
    const m = menu();
    const snapshot = JSON.stringify({ cart, m, ctx });
    const a = price(cart, m, ctx);
    const b = price(cart, m, ctx);
    expect(a).toEqual(b);
    expect(JSON.stringify({ cart, m, ctx })).toBe(snapshot);
  });
});
