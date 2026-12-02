import { describe, expect, it } from 'vitest';
import type { PricedLine } from '@cassidys/contracts';
import { profitPlusRows, quantityText, type ProfitPlusOrder } from '../src/reports/profitplus';

const menu = {
  items: [
    { id: 'pizza_combination', name: 'Combination' },
    { id: 'pizza_hawaiian', name: 'Hawaiian' },
    { id: 'pizza_cheese', name: 'Cheese Pizza' },
    { id: 'pizza_veggie', name: 'Veggie' },
  ],
  modifiers: [
    { id: 'crust_regular', name: 'Regular crust' },
    { id: 'pepperoni', name: 'Pepperoni' },
    { id: 'onion', name: 'Onion' },
    { id: 'ham', name: 'Ham' },
    { id: 'bacon', name: 'Bacon' },
  ],
} as unknown as ProfitPlusOrder['menu'];

function line(p: Partial<PricedLine> & Pick<PricedLine, 'lineId' | 'itemId'>): PricedLine {
  return {
    itemName: p.itemId,
    variantId: 'large',
    variantName: 'Large',
    sizeKey: 'large',
    quantity: 1,
    taxCategoryId: 'food',
    components: [],
    unitCents: 0,
    extendedCents: 0,
    discountCents: 0,
    taxableCents: 0,
    toppingCount: 0,
    kitchen: { name: '', modifiers: [] },
    ...p,
  };
}

const regularCrust = {
  kind: 'INCLUDED' as const,
  label: 'Regular crust (default)',
  cents: 0,
  modifierId: 'crust_regular',
  portion: 'WHOLE' as const,
  action: 'ADD' as const,
};

describe('ProfitPlus sales export (M9-T06)', () => {
  it('counts items and sizes with their net, and toppings by portion and action', () => {
    const order: ProfitPlusOrder = {
      businessDate: '2026-11-06',
      menu,
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 2, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: {
        lines: [
          line({
            lineId: 'a',
            itemId: 'pizza_cheese',
            quantity: 2,
            extendedCents: 4000,
            discountCents: 300,
            components: [
              regularCrust,
              {
                kind: 'MODIFIER',
                label: 'Pepperoni',
                cents: 250,
                modifierId: 'pepperoni',
                portion: 'WHOLE',
                action: 'ADD',
              },
              {
                kind: 'MODIFIER',
                label: 'Extra Onion (left half)',
                cents: 100,
                modifierId: 'onion',
                portion: 'LEFT',
                action: 'EXTRA',
              },
            ],
          }),
        ],
      },
    };
    const rows = profitPlusRows([order]);
    expect(
      rows.map((r) => [r.type, r.name, r.size, r.action, quantityText(r.twelfths), r.netCents]),
    ).toEqual([
      ['Item', 'Cheese Pizza', 'Large', '', '2', 3700],
      // Two pizzas, each with extra onion on half: one pizza's worth.
      ['Modifier', 'Onion', 'Large', 'Extra', '1', null],
      ['Modifier', 'Pepperoni', 'Large', 'Add', '2', null],
      ['Modifier', 'Regular crust', 'Large', 'Default', '2', null],
    ]);
  });

  it('counts a split pizza as its sections, sharing the net and the odd cent', () => {
    const order: ProfitPlusOrder = {
      businessDate: '2026-11-06',
      menu,
      cart: {
        lines: [
          {
            lineId: 's',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
            sections: {
              style: 'HALVES',
              parts: [
                { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
                {
                  portion: 'RIGHT',
                  itemId: 'pizza_hawaiian',
                  modifiers: [
                    {
                      modifierId: 'bacon',
                      action: 'SUBSTITUTE',
                      portion: 'WHOLE',
                      replacesModifierId: 'ham',
                      quantity: 1,
                    },
                  ],
                },
              ],
            },
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: {
        lines: [
          line({
            lineId: 's',
            itemId: 'pizza_cheese',
            itemName: '½ Combination / ½ Hawaiian',
            extendedCents: 2499,
            components: [
              regularCrust,
              {
                kind: 'SUBSTITUTION',
                label: 'Substitute Bacon for Ham (right half)',
                cents: 0,
                modifierId: 'bacon',
                portion: 'RIGHT',
                action: 'SUBSTITUTE',
              },
            ],
          }),
        ],
      },
    };
    const rows = profitPlusRows([order]);
    expect(
      rows.map((r) => [r.type, r.code, r.action, quantityText(r.twelfths), r.netCents]),
    ).toEqual([
      ['Item', 'pizza_combination', '', '0.5', 1250],
      ['Item', 'pizza_hawaiian', '', '0.5', 1249],
      ['Modifier', 'bacon', 'Substitute', '0.5', null],
      // The ham the swap took off the Hawaiian half.
      ['Modifier', 'ham', 'Replaced', '0.5', null],
      ['Modifier', 'crust_regular', 'Default', '1', null],
    ]);
  });

  it('adds up across orders per date, and thirds come to exactly 1', () => {
    const thirds = (date: string, lineId: string): ProfitPlusOrder => ({
      businessDate: date,
      menu,
      cart: {
        lines: [
          {
            lineId,
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
            sections: {
              style: 'THIRDS',
              parts: [
                { portion: 'T1', itemId: 'pizza_veggie', modifiers: [] },
                { portion: 'T2', itemId: 'pizza_veggie', modifiers: [] },
                { portion: 'T3', itemId: 'pizza_veggie', modifiers: [] },
              ],
            },
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: { lines: [line({ lineId, itemId: 'pizza_cheese', extendedCents: 1000 })] },
    });
    const rows = profitPlusRows([
      thirds('2026-11-07', 'x'),
      thirds('2026-11-06', 'y'),
      thirds('2026-11-07', 'z'),
    ]);
    expect(rows.map((r) => [r.date, r.code, quantityText(r.twelfths), r.netCents])).toEqual([
      ['2026-11-06', 'pizza_veggie', '1', 1000],
      ['2026-11-07', 'pizza_veggie', '2', 2000],
    ]);
  });

  it('keeps food made then cancelled apart as waste, with no sales (R-06)', () => {
    const sold: ProfitPlusOrder = {
      businessDate: '2026-11-06',
      menu,
      cart: {
        lines: [
          { lineId: 'w', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: { lines: [line({ lineId: 'w', itemId: 'pizza_cheese', extendedCents: 1500 })] },
    };
    const rows = profitPlusRows([sold, { ...sold, waste: true }]);
    expect(rows.map((r) => [r.outcome, r.code, quantityText(r.twelfths), r.netCents])).toEqual([
      ['Sold', 'pizza_cheese', '1', 1500],
      ['Waste', 'pizza_cheese', '1', 0],
    ]);
  });

  it('writes quantities exactly to three decimals at most', () => {
    expect([12, 6, 3, 4, 8, 27, 0, 1].map(quantityText)).toEqual([
      '1',
      '0.5',
      '0.25',
      '0.333',
      '0.667',
      '2.25',
      '0',
      '0.083',
    ]);
  });
});
