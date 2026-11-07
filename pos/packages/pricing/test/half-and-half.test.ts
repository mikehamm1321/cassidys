import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type MenuDocumentInput,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

type Policies = NonNullable<MenuDocumentInput['policies']>;

function menu(policies: Partial<Policies> = {}): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .category('drinks')
    .modifier('original', { name: 'Original crust' })
    .modifier('deep_dish', { name: 'Deep dish', prices: { large: 150, medium: 100 } })
    .group('crust', ['original', 'deep_dish'], { min: 1, max: 1, default: ['original'] })
    .topping('pepperoni', { large: 200, medium: 150 }, { printLabel: 'PEPP' })
    .topping('mushroom', { large: 125, medium: 100 })
    .topping('black_olive', { large: 100, medium: 75 }, { printLabel: 'BLK OLV' })
    .topping('green_pepper', { large: 100, medium: 75 })
    .topping('sausage', { large: 200, medium: 150 })
    .topping('extra_cheese', { large: 150, medium: 125 }, { printLabel: 'XTRA CHZ' })
    .toppingGroup('toppings', [
      'pepperoni',
      'mushroom',
      'black_olive',
      'green_pepper',
      'sausage',
      'extra_cheese',
    ])
    .pizza('pizza_cheese', {
      name: 'Cheese Pizza',
      prices: { medium: 1299, large: 1599 },
      groups: ['crust', 'toppings'],
    })
    .pizza('pizza_combination', {
      name: 'Combination',
      prices: { large: 2199 },
      groups: ['crust', 'toppings'],
      recipe: ['pepperoni', 'mushroom', 'black_olive'],
    })
    .pizza('pizza_veggie', {
      name: 'Veggie',
      prices: { medium: 1799, large: 2099 },
      groups: ['crust', 'toppings'],
      recipe: ['mushroom', 'black_olive', 'green_pepper'],
    })
    .item('soda', { categoryId: 'drinks', prices: { regular: 199 } })
    .policies({ splitPricing: 'HIGHER_HALF', ...policies })
    .build();
}

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

interface Mod {
  modifierId: string;
  action?: string;
  portion?: string;
  replacesModifierId?: string;
}
interface Half {
  itemId: string;
  modifiers?: Mod[];
}
function line(
  left: Half,
  right: Half,
  opts: { modifiers?: Mod[]; variantId?: string; itemId?: string; quantity?: number } = {},
  m = menu(),
): QuoteResult {
  return price(
    CartSchema.parse({
      lines: [
        {
          itemId: opts.itemId ?? 'pizza_cheese',
          variantId: opts.variantId ?? 'large',
          quantity: opts.quantity ?? 1,
          modifiers: opts.modifiers ?? [],
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', ...left },
              { portion: 'RIGHT', ...right },
            ],
          },
        },
      ],
    }),
    m,
    ctx,
  );
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const unit = (r: QuoteResult): number => ok(r).lines[0]?.unitCents ?? -1;
const kitchen = (r: QuoteResult): string[] =>
  ok(r).lines[0]?.kitchen.modifiers.map((k) => `${k.portion}:${k.action}:${k.label}`) ?? [];
const errs = (r: QuoteResult): string[] =>
  r.ok ? [] : r.errors.map((e) => `${e.code}: ${e.message}`);

describe('half-and-half pizzas (M2-T07)', () => {
  it('BLUEPRINT §21.4: half Combination / half custom pepperoni, extra cheese whole = $24.49', () => {
    const r = line(
      { itemId: 'pizza_combination' },
      { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
      { modifiers: [{ modifierId: 'extra_cheese' }] },
    );
    // Higher half 2199 + pepperoni on the custom half 100 + extra cheese whole (75 + 75)
    expect(unit(r)).toBe(2449);
    const q = ok(r);
    expect(q.lines[0]?.itemName).toBe('½ Combination / ½ Cheese Pizza');
    expect(q.lines[0]?.kitchen.name).toBe('Large ½ Combination / ½ Cheese Pizza');
    expect(q.lines[0]?.toppingCount).toBe(1.5); // ½ pepperoni + 2 × ½ extra cheese
    expect(q.explanation[0]).toBe('Large ½ Combination / ½ Cheese Pizza $24.49');
    expect(kitchen(r)).toEqual([
      'WHOLE:ADD:Original crust',
      'LEFT:ADD:XTRA CHZ',
      'RIGHT:ADD:XTRA CHZ',
      'RIGHT:ADD:PEPP',
    ]);
  });

  it('a whole topping included on one half is charged only on the other half', () => {
    // pepperoni: in Combination, not in Veggie → half price once
    expect(
      unit(
        line(
          { itemId: 'pizza_combination' },
          { itemId: 'pizza_veggie' },
          { modifiers: [{ modifierId: 'pepperoni' }] },
        ),
      ),
    ).toBe(2199 + 100);
    // mushroom: in both → free
    expect(
      unit(
        line(
          { itemId: 'pizza_combination' },
          { itemId: 'pizza_veggie' },
          { modifiers: [{ modifierId: 'mushroom' }] },
        ),
      ),
    ).toBe(2199);
    // sausage: in neither → both halves
    expect(
      unit(
        line(
          { itemId: 'pizza_combination' },
          { itemId: 'pizza_veggie' },
          { modifiers: [{ modifierId: 'sausage' }] },
        ),
      ),
    ).toBe(2199 + 200);
  });

  it('prices the base per policy: higher half, average, or sum of halves', () => {
    const l = { itemId: 'pizza_combination' };
    const rgt = { itemId: 'pizza_cheese' };
    expect(unit(line(l, rgt))).toBe(2199);
    expect(unit(line(l, rgt, {}, menu({ splitPricing: 'AVERAGE' })))).toBe(1899);
    expect(unit(line(l, rgt, {}, menu({ splitPricing: 'SUM_OF_HALVES' })))).toBe(1899); // (2199 + 1599) × ½ = 1899, rounded once (not 1100 + 800)
    expect(ok(line(l, rgt)).lines[0]?.components[0]?.label).toBe(
      '½ Combination / ½ Cheese Pizza (Large, priced as the higher half)',
    );
    expect(ok(line(l, l)).lines[0]?.components[0]?.label).toBe(
      '½ Combination / ½ Combination (Large)',
    );
  });

  it('whole-pizza choices (crust) apply once; deep dish is a whole charge', () => {
    const r = line(
      { itemId: 'pizza_cheese' },
      { itemId: 'pizza_cheese' },
      { modifiers: [{ modifierId: 'deep_dish' }] },
    );
    expect(unit(r)).toBe(1599 + 150);
    expect(kitchen(r)).toEqual(['WHOLE:ADD:Deep dish']);
  });

  it('changes inside a half stay on that half: remove, light, extra, substitute', () => {
    const r = line(
      {
        itemId: 'pizza_combination',
        modifiers: [
          { modifierId: 'black_olive', action: 'REMOVE' },
          { modifierId: 'pepperoni', action: 'EXTRA' },
        ],
      },
      {
        itemId: 'pizza_veggie',
        modifiers: [
          { modifierId: 'sausage', action: 'SUBSTITUTE', replacesModifierId: 'green_pepper' },
          { modifierId: 'mushroom', action: 'LIGHT' },
        ],
      },
    );
    expect(unit(r)).toBe(2199 + 100); // extra pepperoni on the left half only; substitution same tier free
    expect(kitchen(r)).toEqual([
      'WHOLE:ADD:Original crust',
      'LEFT:EXTRA:XTRA PEPP',
      'LEFT:REMOVE:NO BLK OLV',
      'RIGHT:REMOVE:NO GREEN PEPPER',
      'RIGHT:SUBSTITUTE:SUB Sausage',
      'RIGHT:LIGHT:LIGHT Mushroom',
    ]);
    const credit = line(
      { itemId: 'pizza_combination', modifiers: [{ modifierId: 'black_olive', action: 'REMOVE' }] },
      { itemId: 'pizza_cheese' },
      {},
      menu({ removalCreditCents: 50 }),
    );
    expect(unit(credit)).toBe(2199 - 25); // half of the credit for half a pizza
  });

  it('quantity multiplies the whole half-and-half line', () => {
    const r = ok(
      line({ itemId: 'pizza_combination' }, { itemId: 'pizza_cheese' }, { quantity: 3 }),
    );
    expect(r.lines[0]?.extendedCents).toBe(3 * 2199);
  });

  it('works in any size both halves share', () => {
    expect(
      unit(
        line(
          { itemId: 'pizza_veggie' },
          { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
          { variantId: 'medium' },
        ),
      ),
    ).toBe(1799 + 75);
  });

  it('rejects structurally invalid halves with precise paths', () => {
    expect(errs(line({ itemId: 'soda' }, { itemId: 'pizza_cheese' }))).toEqual([
      'SECTIONS_INVALID: Soda is not a pizza, so it cannot be a section',
    ]);
    expect(
      errs(
        line({ itemId: 'pizza_combination' }, { itemId: 'pizza_cheese' }, { variantId: 'medium' }),
      ),
    ).toEqual([
      'SECTIONS_INVALID: Combination does not come in Medium, so it cannot be part of one',
    ]);
    expect(
      errs(
        line(
          { itemId: 'pizza_cheese' },
          { itemId: 'pizza_cheese' },
          { itemId: 'soda', variantId: 'regular' },
        ),
      ),
    ).toEqual(['SECTIONS_INVALID: Soda cannot be split']);
    expect(errs(line({ itemId: 'nope' }, { itemId: 'pizza_cheese' }))[0]).toMatch(/^ITEM_UNKNOWN/);
    expect(
      errs(
        line(
          { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni', portion: 'RIGHT' }] },
          { itemId: 'pizza_cheese' },
        ),
      ),
    ).toEqual([
      'INVALID_PORTION: Inside a section, toppings cover that section; leave portion out',
    ]);
    expect(
      errs(
        line(
          { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'deep_dish' }] },
          { itemId: 'pizza_cheese' },
        ),
      ),
    ).toEqual([
      'INVALID_PORTION: Deep dish applies to the whole pizza; put it on the line, not a section',
    ]);
    expect(
      errs(
        line(
          { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni', action: 'REMOVE' }] },
          { itemId: 'pizza_cheese' },
        ),
      )[0],
    ).toMatch(/nothing to remove/);
  });
});
