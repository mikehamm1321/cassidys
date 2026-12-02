import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema } from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { price } from '../src/index';

const ctx = PricingContextSchema.parse({
  locationId: 'loc_test',
  at: '2026-11-10T18:30:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const menu = () =>
  menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .pizza('pizza_cheese', { prices: { medium: 1299, large: 1599 } })
    .coupon('ten', { description: '10% off', type: 'PERCENT', percentBps: 1000 })
    .build();

// Audit A1-05: two lines 'a' (Medium 1299 + Large 1599) with TEN gave a 320 discount
// (the Large credited twice); correct would be 130 + 160 = 290. Refused instead.
describe('a repeated line id (A1-05)', () => {
  it('two explicit ids "a" are refused at the second line', () => {
    const r = price(
      CartSchema.parse({
        couponCodes: ['TEN'],
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'medium' },
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large' },
        ],
      }),
      menu(),
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors.map((e) => [e.code, e.path, e.lineId])).toEqual([
        ['LINE_ID_DUPLICATE', 'lines.1.lineId', 'a'],
      ]);
  });

  it('an explicit "line-2" colliding with the second line’s positional id is refused', () => {
    const r = price(
      CartSchema.parse({
        lines: [
          { lineId: 'line-2', itemId: 'pizza_cheese', variantId: 'large' },
          { itemId: 'pizza_cheese', variantId: 'medium' },
        ],
      }),
      menu(),
      ctx,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.code)).toEqual(['LINE_ID_DUPLICATE']);
  });

  it('distinct ids and id-less lines still price: 10% of 1299 + 1599 = 130 + 160 = 290', () => {
    const r = price(
      CartSchema.parse({
        couponCodes: ['TEN'],
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'medium' },
          { lineId: 'b', itemId: 'pizza_cheese', variantId: 'large' },
        ],
      }),
      menu(),
      ctx,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.discountCents).toBe(290);
  });
});
