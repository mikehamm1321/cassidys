import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/index';

const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

function kitchenNames(lines: { itemId: string; variantId: string; modifiers?: object[] }[]) {
  const q = price(CartSchema.parse({ lines }), cassidysMenu('loc_hub'), ctx);
  if (!q.ok) throw new Error(JSON.stringify(q.errors));
  return q.lines.map((l) => l.kitchen.name);
}

describe('kitchen names', () => {
  // Found by hand: "Regular 2 Liter Soda", "Regular Bread Sticks" on tickets. The size
  // word says nothing when the item comes in one size only.
  it('leave out the size of an item that comes in one size', () => {
    expect(
      kitchenNames([
        { itemId: 'soda_2l', variantId: 'regular', modifiers: [{ modifierId: 'coke' }] },
        { itemId: 'breadsticks', variantId: 'regular' },
        { itemId: 'wings_10', variantId: 'regular' },
      ]),
    ).toEqual(['2 Liter Soda', 'Bread Sticks', 'Buffalo Wings, 10 pc']);
  });

  it('keep the size when there is a choice of sizes', () => {
    expect(
      kitchenNames([
        { itemId: 'garlic_twists', variantId: 'small' },
        { itemId: 'pizza_combination', variantId: 'large' },
        // Strawberry Pizza is Large only, but it is a pizza: the kitchen needs the size.
        { itemId: 'pizza_strawberry', variantId: 'large' },
      ]),
    ).toEqual(['Small Garlic Twists', 'Large Combination', 'Large Strawberry Pizza']);
  });
});
