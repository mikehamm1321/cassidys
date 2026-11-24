import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { clarifyForAgent, price } from '../src/index';

/** Cart modifiers as a client sends them; CartSchema.parse fills the defaults. */
type CartModifierInput = Record<string, unknown>;

const ctx = PricingContextSchema.parse({
  locationId: 'loc_cassidys',
  at: '2026-11-17T18:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

/** Large ½ Combination / ½ Cheese, with whole-pizza and left-section modifiers. */
const split = (lineMods: CartModifierInput[], leftMods: CartModifierInput[] = []) =>
  price(
    CartSchema.parse({
      lines: [
        {
          lineId: 'a',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: lineMods,
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_combination', modifiers: leftMods },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    }),
    cassidysMenu(),
    ctx,
  );

const HAM_FOR_PEPPERONI = {
  modifierId: 'ham',
  action: 'SUBSTITUTE',
  replacesModifierId: 'pepperoni',
} as const;

// Audit A1-02 (MAX_SECTION, Cassidy's): a swap on the whole of a split pizza was priced as a
// full-price add (3739) and the kitchen never saw "NO PEPPERONI". It is refused; the swap
// belongs on the half whose pizza has the topping.
describe('a substitution on the whole of a split pizza (A1-02)', () => {
  it('is refused, saying to put the swap on the half that has the topping', () => {
    const q = split([HAM_FOR_PEPPERONI]);
    expect(q.ok).toBe(false);
    if (q.ok) return;
    expect(q.errors.map((e) => [e.code, e.path, e.lineId])).toEqual([
      ['INVALID_ACTION', 'lines.0.modifiers.0.modifierId', 'a'],
    ]);
    expect(q.errors[0]?.message).toMatch(/half|section/);
    expect(q.errors[0]?.message).toContain('Pepperoni');
    expect(q.errors[0]?.suggestions).toEqual(['LEFT']); // the Combination half has pepperoni
  });

  it('the AI agent gets the message, not an offer to turn the swap into a full-price add', () => {
    const cart = CartSchema.parse({
      lines: [
        {
          lineId: 'a',
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: [HAM_FOR_PEPPERONI],
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_combination' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    });
    const q = price(cart, cassidysMenu(), ctx);
    if (q.ok) throw new Error('expected a refusal');
    const [c] = clarifyForAgent(q.errors, cart, cassidysMenu());
    expect(c?.fix).toBe('none');
    expect(c?.ask).toMatch(/section that has Pepperoni/);
  });

  it('the same swap inside the Combination half is free and tells the kitchen (3429)', () => {
    const q = split([], [HAM_FOR_PEPPERONI]);
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    const line = q.lines[0];
    expect(line?.unitCents).toBe(3429); // Large specialty 3429; equal-tier swap is free
    expect(line?.kitchen.modifiers).toEqual(
      expect.arrayContaining([
        { label: 'NO PEPPERONI', portion: 'LEFT', action: 'REMOVE' },
        { label: 'SUB Ham', portion: 'LEFT', action: 'SUBSTITUTE' },
      ]),
    );
  });

  it('REMOVE and EXTRA on the whole split pizza keep working', () => {
    expect(split([{ modifierId: 'pepperoni', action: 'REMOVE' }]).ok).toBe(true);
    expect(split([{ modifierId: 'pepperoni', action: 'EXTRA' }]).ok).toBe(true);
  });

  it('a swap on a whole (unsplit) Combination is still accepted', () => {
    const q = price(
      CartSchema.parse({
        lines: [
          { itemId: 'pizza_combination', variantId: 'large', modifiers: [HAM_FOR_PEPPERONI] },
        ],
      }),
      cassidysMenu(),
      ctx,
    );
    expect(q.ok).toBe(true);
    if (q.ok) expect(q.lines[0]?.unitCents).toBe(3429);
  });
});
