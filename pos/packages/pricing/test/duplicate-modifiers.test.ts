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
const quote = (modifiers: object[]) =>
  price(
    CartSchema.parse({ lines: [{ itemId: 'pizza_cheese', variantId: 'large', modifiers }] }),
    cassidysMenu('loc_hub'),
    ctx,
  );

// Risk R-04 (playbook PZ-09): the same topping sent twice on one pizza (or one section) was
// charged twice and slipped past "pick at most N". It is refused, naming the topping; more
// of it is Extra or Double, and two of a side is the quantity.
describe('a topping listed twice (R-04)', () => {
  it('is refused, pointing at the second one', () => {
    const q = quote([{ modifierId: 'pepperoni' }, { modifierId: 'pepperoni' }]);
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.path])).toEqual([
      ['INVALID_ACTION', 'lines.0.modifiers.1.modifierId'],
    ]);
    expect(q.errors[0]?.message).toMatch(/Pepperoni is already on this pizza.*Extra or Double/);
  });

  it('counts the same topping and portion once whatever the action', () => {
    const q = quote([{ modifierId: 'pepperoni' }, { modifierId: 'pepperoni', action: 'EXTRA' }]);
    expect(q.ok).toBe(false);
  });

  it('is refused inside one section of a split pizza too', () => {
    const q = price(
      CartSchema.parse({
        lines: [
          {
            itemId: 'pizza_cheese',
            variantId: 'large',
            sections: {
              style: 'HALVES',
              parts: [
                {
                  portion: 'LEFT',
                  itemId: 'pizza_cheese',
                  modifiers: [{ modifierId: 'pepperoni' }, { modifierId: 'pepperoni' }],
                },
                { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
              ],
            },
          },
        ],
      }),
      cassidysMenu('loc_hub'),
      ctx,
    );
    expect(q.ok).toBe(false);
  });

  it('still allows it on different halves, and Extra on its own', () => {
    expect(
      quote([
        { modifierId: 'pepperoni', portion: 'LEFT' },
        { modifierId: 'pepperoni', portion: 'RIGHT' },
      ]).ok,
    ).toBe(true);
    expect(quote([{ modifierId: 'pepperoni', action: 'EXTRA' }]).ok).toBe(true);
  });
});
