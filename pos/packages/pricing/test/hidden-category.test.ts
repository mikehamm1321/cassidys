import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema, type QuoteResult } from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-17T18:00:00-08:00',
  channel: 'WEB',
  fulfillmentType: 'PICKUP',
});

/** A menu with a hidden "Seasonal" category: the POS grid and the AI menu leave it out. */
const menu = () =>
  menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .category('seasonal', 'Seasonal', { active: false })
    .pizza('pizza_cheese', { prices: { large: 1599 } })
    .pizza('pizza_pumpkin', { categoryId: 'seasonal', prices: { large: 1899 } })
    .item('pumpkin_pie', { categoryId: 'seasonal', prices: 500 })
    .combo('pie_deal', 1999, [
      { id: 'pizza', name: 'Any pizza', eligibleCategoryIds: ['pizza'] },
      { id: 'dessert', name: 'Dessert', eligibleItemIds: ['pumpkin_pie'] },
    ])
    .build();

const codes = (r: QuoteResult) => (r.ok ? [] : r.errors.map((e) => [e.code, e.path]));

// Audit A1-07: a cached website or AI cart could still order (and be charged for) an item
// whose category the owner hid. It is refused like an inactive item.
describe('an item in a hidden (inactive) category (A1-07)', () => {
  it('is refused as ITEM_UNAVAILABLE on a line', () => {
    const r = price(
      CartSchema.parse({ lines: [{ itemId: 'pumpkin_pie', variantId: 'regular' }] }),
      menu(),
      ctx,
    );
    expect(codes(r)).toEqual([['ITEM_UNAVAILABLE', 'lines.0.itemId']]);
  });

  it('is refused as a section of a split pizza', () => {
    const r = price(
      CartSchema.parse({
        lines: [
          {
            itemId: 'pizza_cheese',
            variantId: 'large',
            sections: {
              style: 'HALVES',
              parts: [
                { portion: 'LEFT', itemId: 'pizza_pumpkin' },
                { portion: 'RIGHT', itemId: 'pizza_cheese' },
              ],
            },
          },
        ],
      }),
      menu(),
      ctx,
    );
    expect(codes(r)).toEqual([['ITEM_UNAVAILABLE', 'lines.0.sections.parts.0.itemId']]);
  });

  it('is refused in a combo slot', () => {
    const slot = (slotId: string) => ({ comboId: 'pie_deal', instance: '1', slotId });
    const r = price(
      CartSchema.parse({
        lines: [
          { itemId: 'pizza_cheese', variantId: 'large', combo: slot('pizza') },
          { itemId: 'pumpkin_pie', variantId: 'regular', combo: slot('dessert') },
        ],
      }),
      menu(),
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors[0]).toMatchObject({ code: 'ITEM_UNAVAILABLE', path: 'lines.1.itemId' });
  });

  it('items in active categories still price', () => {
    const r = price(
      CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'large' }] }),
      menu(),
      ctx,
    );
    expect(r.ok).toBe(true);
  });
});
