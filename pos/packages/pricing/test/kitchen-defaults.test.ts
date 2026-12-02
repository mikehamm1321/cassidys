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

function quote(lines: object[]) {
  const q = price(CartSchema.parse({ lines }), cassidysMenu('loc_hub'), ctx);
  if (!q.ok) throw new Error(JSON.stringify(q.errors));
  return q;
}
const kitchen = (lines: object[]) =>
  quote(lines).lines.map((l) => l.kitchen.modifiers.map((m) => m.label));

// Q-43 (owner, 2026-11-09): "regular crust is default unless they choose pan". The
// kitchen sees the crust only when it is Pan; other groups' defaults still print.
describe('defaults on kitchen tickets (Q-43)', () => {
  it('leave out the regular crust, untouched or tapped', () => {
    expect(
      kitchen([
        { itemId: 'pizza_cheese', variantId: 'large' },
        {
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [{ modifierId: 'crust_regular' }, { modifierId: 'pepperoni' }],
        },
      ]),
    ).toEqual([[], ['Pepperoni']]);
  });

  it('print Pan', () => {
    expect(
      kitchen([
        { itemId: 'pizza_cheese', variantId: 'large', modifiers: [{ modifierId: 'crust_pan' }] },
      ]),
    ).toEqual([['PAN']]);
  });

  it('keep defaults the kitchen needs from other groups', () => {
    expect(kitchen([{ itemId: 'wings_10', variantId: 'regular' }])).toEqual([['Regular (sauced)']]);
  });

  it('still price and explain the regular crust', () => {
    const line = quote([{ itemId: 'pizza_cheese', variantId: 'large' }]).lines[0];
    expect(line?.components.map((c) => c.label)).toContain('Regular crust (default)');
  });
});
