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

function menu(policies: Partial<MenuDocumentInput['policies']> = {}) {
  const input: MenuDocumentInput = {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [{ id: 'food', name: 'Food', rateBps: 0 }],
    categories: [{ id: 'pizza', name: 'Pizza', sortOrder: 1 }],
    items: [
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Cheese Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1599 }],
        modifierGroupIds: ['crust', 'toppings'],
      },
    ],
    modifierGroups: [
      {
        id: 'crust',
        name: 'Crust',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['original'],
        modifierIds: ['original', 'thin'],
      },
      {
        id: 'toppings',
        name: 'Toppings',
        modifierIds: ['pepperoni', 'mushroom', 'olive', 'anchovy', 'truffle'],
        portionable: true,
      },
    ],
    modifiers: [
      { id: 'original', name: 'Original crust' },
      { id: 'thin', name: 'Thin crust' },
      {
        id: 'pepperoni',
        name: 'Pepperoni',
        pricesBySize: { large: 200 },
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
      {
        id: 'olive',
        name: 'Black olive',
        defaultPriceCents: 100,
        allowsPortions: true,
        countsAsTopping: true,
      },
      {
        id: 'anchovy',
        name: 'Anchovy',
        defaultPriceCents: 300,
        allowsPortions: false,
        countsAsTopping: true,
      },
      {
        id: 'truffle',
        name: 'Truffle oil',
        defaultPriceCents: 500,
        allowsPortions: true,
        allowsExtra: false,
        countsAsTopping: false,
      },
    ],
    policies,
  };
  return MenuDocumentSchema.parse(input);
}

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

interface Mod {
  modifierId: string;
  portion?: string;
  action?: string;
  quantity?: number;
}
function pizza(mods: Mod[], m = menu()): QuoteResult {
  return price(
    CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'large', modifiers: mods }] }),
    m,
    ctx,
  );
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
function toppingsCents(r: QuoteOk): number {
  return (r.lines[0]?.unitCents ?? 0) - 1599;
}
function errorsOf(r: QuoteResult): { code: string; message: string }[] {
  return r.ok ? [] : r.errors.map((e) => ({ code: e.code, message: e.message }));
}

describe('portions (M2-T04)', () => {
  it('prices halves at the half factor, rounding half-up', () => {
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', portion: 'LEFT' }])))).toBe(100);
    expect(toppingsCents(ok(pizza([{ modifierId: 'mushroom', portion: 'RIGHT' }])))).toBe(63); // 62.5 → 63
    const both = ok(
      pizza([
        { modifierId: 'pepperoni', portion: 'LEFT' },
        { modifierId: 'olive', portion: 'RIGHT' },
      ]),
    );
    expect(toppingsCents(both)).toBe(150);
    expect(both.lines[0]?.toppingCount).toBe(1);
  });

  it('labels portions in the explanation and kitchen snapshot', () => {
    const r = ok(
      pizza([
        { modifierId: 'pepperoni', portion: 'LEFT' },
        { modifierId: 'olive', action: 'EXTRA' },
      ]),
    );
    expect(r.explanation).toContain('  Pepperoni (left half) +$1.00');
    expect(r.explanation).toContain('  Extra Black olive +$2.00');
    expect(r.lines[0]?.kitchen.modifiers).toEqual([
      { label: 'Original crust', portion: 'WHOLE', action: 'ADD' },
      { label: 'PEPP', portion: 'LEFT', action: 'ADD' },
      { label: 'XTRA Black olive', portion: 'WHOLE', action: 'EXTRA' },
    ]);
  });

  it('offers quarters and thirds only when the policy enables them, priced proportionally under BY_FRACTION', () => {
    const off = pizza([{ modifierId: 'pepperoni', portion: 'Q1' }]);
    expect(errorsOf(off)).toEqual([
      {
        code: 'INVALID_PORTION',
        message: 'Q1 portions are not offered (allowed: WHOLE, LEFT, RIGHT)',
      },
    ]);

    const quarters = menu({
      partialToppingPricing: 'BY_FRACTION',
      portionModes: ['WHOLE', 'LEFT', 'RIGHT', 'Q1', 'Q2', 'Q3', 'Q4', 'T1', 'T2', 'T3'],
    });
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', portion: 'Q1' }], quarters)))).toBe(
      50,
    );
    expect(toppingsCents(ok(pizza([{ modifierId: 'mushroom', portion: 'Q3' }], quarters)))).toBe(
      31,
    ); // 31.25 → 31
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', portion: 'T2' }], quarters)))).toBe(
      67,
    ); // 66.67 → 67
    const line = ok(
      pizza(
        [
          { modifierId: 'pepperoni', portion: 'Q1' },
          { modifierId: 'olive', portion: 'T1' },
        ],
        quarters,
      ),
    ).lines[0];
    expect(line?.toppingCount).toBeCloseTo(0.25 + 1 / 3, 6);
  });

  it('full price per half (Q-02 alternative) scales smaller portions from the half', () => {
    const full = menu({
      partialToppingPricing: 'BY_FRACTION',
      halfPortionFactor: { numerator: 1, denominator: 1 },
      portionModes: ['WHOLE', 'LEFT', 'RIGHT', 'Q1', 'Q2', 'Q3', 'Q4'],
    });
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', portion: 'LEFT' }], full)))).toBe(
      200,
    );
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', portion: 'Q2' }], full)))).toBe(100);
  });

  it('rejects portions on toppings or groups that do not allow them', () => {
    expect(errorsOf(pizza([{ modifierId: 'anchovy', portion: 'LEFT' }]))).toEqual([
      { code: 'INVALID_PORTION', message: 'Anchovy can only go on the whole Cheese Pizza' },
    ]);
    expect(errorsOf(pizza([{ modifierId: 'thin', portion: 'LEFT' }]))[0]?.code).toBe(
      'INVALID_PORTION',
    );
  });

  // Audit A1-03 / risk R-19: this pinned the double charge (300, count 1.5). A whole and a
  // half of one topping now are refused; more of it is Extra (or Extra on that half).
  it('a whole and a half of the same topping is refused (R-19; was charged 300, counted 1.5)', () => {
    const r = pizza([{ modifierId: 'pepperoni' }, { modifierId: 'pepperoni', portion: 'LEFT' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.code)).toEqual(['INVALID_ACTION']);
    // Both halves, separately, still both count.
    const halves = ok(
      pizza([
        { modifierId: 'pepperoni', portion: 'LEFT' },
        { modifierId: 'pepperoni', portion: 'RIGHT' },
      ]),
    );
    expect(toppingsCents(halves)).toBe(200);
    expect(halves.lines[0]?.toppingCount).toBe(1);
  });
});

describe('actions (M2-T05)', () => {
  it('prices ADD, LIGHT, ON_SIDE at one portion and EXTRA/DOUBLE per policy', () => {
    const table: [Mod, number, number][] = [
      [{ modifierId: 'pepperoni' }, 200, 1],
      [{ modifierId: 'pepperoni', action: 'LIGHT' }, 200, 1],
      [{ modifierId: 'pepperoni', action: 'ON_SIDE' }, 200, 1],
      [{ modifierId: 'pepperoni', action: 'EXTRA' }, 400, 2],
      [{ modifierId: 'pepperoni', action: 'DOUBLE' }, 400, 2],
      [{ modifierId: 'pepperoni', action: 'EXTRA', portion: 'LEFT' }, 200, 1],
      [{ modifierId: 'pepperoni', quantity: 2 }, 400, 2],
    ];
    for (const [mod, cents, count] of table) {
      const r = ok(pizza([mod]));
      expect(toppingsCents(r), JSON.stringify(mod)).toBe(cents);
      expect(r.lines[0]?.toppingCount, JSON.stringify(mod)).toBe(count);
    }
  });

  it('follows the counting policies (Q-04): EXTRA counts 2, DOUBLE counts 3', () => {
    const m = menu({ extraCountsAsToppings: 2, doubleCountsAsToppings: 3 });
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', action: 'EXTRA' }], m)))).toBe(600);
    expect(
      ok(pizza([{ modifierId: 'pepperoni', action: 'EXTRA' }], m)).lines[0]?.toppingCount,
    ).toBe(3);
    expect(toppingsCents(ok(pizza([{ modifierId: 'pepperoni', action: 'DOUBLE' }], m)))).toBe(600);
  });

  it('LIGHT can be free by policy', () => {
    const m = menu({ lightPricing: 'FREE' });
    const r = ok(pizza([{ modifierId: 'pepperoni', action: 'LIGHT' }], m));
    expect(toppingsCents(r)).toBe(0);
    expect(r.explanation).toContain('  Light Pepperoni no charge');
    expect(r.lines[0]?.toppingCount).toBe(1);
  });

  it('toppings that do not count toward N-topping deals are priced but not counted', () => {
    const r = ok(pizza([{ modifierId: 'truffle' }]));
    expect(toppingsCents(r)).toBe(500);
    expect(r.lines[0]?.toppingCount).toBe(0);
  });

  it('rejects EXTRA/DOUBLE where the modifier forbids it, and SUBSTITUTE until M2-T06', () => {
    expect(errorsOf(pizza([{ modifierId: 'truffle', action: 'EXTRA' }]))).toEqual([
      { code: 'INVALID_ACTION', message: 'Truffle oil cannot be ordered extra' },
    ]);
    expect(errorsOf(pizza([{ modifierId: 'pepperoni', action: 'SUBSTITUTE' }]))[0]?.code).toBe(
      'INVALID_ACTION',
    );
  });

  it('prints kitchen prefixes per action', () => {
    const r = ok(
      pizza([
        { modifierId: 'pepperoni', action: 'LIGHT' },
        { modifierId: 'mushroom', action: 'DOUBLE', portion: 'RIGHT' },
        { modifierId: 'olive', action: 'ON_SIDE' },
        { modifierId: 'original', action: 'REMOVE' },
        { modifierId: 'thin' },
      ]),
    );
    expect(r.lines[0]?.kitchen.modifiers.map((k) => `${k.portion}:${k.label}`)).toEqual([
      'WHOLE:Thin crust',
      'WHOLE:NO ORIGINAL CRUST',
      'WHOLE:LIGHT PEPP',
      'RIGHT:DBL Mushroom',
      'WHOLE:SIDE Black olive',
    ]);
  });
});
