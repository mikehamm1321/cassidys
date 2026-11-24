import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  PricingContextSchema,
  type QuoteOk,
  type QuoteResult,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/engine/price';

/**
 * Split pizzas and free ranch against Cassidy's real menu (ADR-0011,
 * docs/discovery/CASSIDYS_MENU_AND_PRICING.md §3.6 and §5). The same cases
 * live as verified golden fixtures; this file checks the engine's explanation
 * and structure, which fixtures do not.
 */
const menu = cassidysMenu();
const ctx = PricingContextSchema.parse({
  locationId: 'loc_cassidys',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});

function quote(lines: unknown[], cart: Record<string, unknown> = {}): QuoteResult {
  return price(CartSchema.parse({ lines, ...cart }), menu, ctx);
}
function ok(r: QuoteResult): QuoteOk {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const sectioned = (
  style: 'HALVES' | 'THIRDS' | 'QUARTERS',
  parts: { portion: string; itemId: string; modifiers?: unknown[] }[],
  extra: Record<string, unknown> = {},
): unknown => ({
  lineId: 'p',
  itemId: 'pizza_cheese',
  variantId: 'large',
  sections: { style, parts },
  ...extra,
});

describe('split pizzas priced as the most expensive section (ADR-0011)', () => {
  it('names the winning section and keeps the cheaper sections on the ticket at no charge', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          { portion: 'LEFT', itemId: 'pizza_combination' },
          { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
        ]),
      ]),
    );
    const l = r.lines[0];
    expect(l?.unitCents).toBe(3429);
    expect(l?.itemName).toBe('½ Combination / ½ Cheese Pizza');
    expect(l?.components[0]).toMatchObject({
      kind: 'BASE',
      label: '½ Combination / ½ Cheese Pizza (Large, priced as the ½ Combination)',
      cents: 3429,
    });
    // The pepperoni half is listed (the kitchen needs it) but costs nothing.
    const pep = l?.components.find((c) => c.modifierId === 'pepperoni');
    expect(pep).toMatchObject({ cents: 0, portion: 'RIGHT' });
    expect(pep?.label).toContain('covered by the split price');
    expect(l?.kitchen.modifiers).toContainEqual({
      label: 'Pepperoni',
      portion: 'RIGHT',
      action: 'ADD',
    });
    expect(l?.baseNote).toBe('priced as the most expensive section (½ Combination)');
    expect(r.explanation).toContain('  priced as the most expensive section (½ Combination)');
  });

  it('charges a section topping at half whether the section is a half, a third or a quarter', () => {
    const half = ok(
      quote([
        sectioned('HALVES', [
          { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
          { portion: 'RIGHT', itemId: 'pizza_cheese' },
        ]),
      ]),
    );
    const third = ok(
      quote([
        sectioned('THIRDS', [
          { portion: 'T1', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
          { portion: 'T2', itemId: 'pizza_cheese' },
          { portion: 'T3', itemId: 'pizza_cheese' },
        ]),
      ]),
    );
    const quarter = ok(
      quote([
        sectioned('QUARTERS', [
          { portion: 'Q1', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
          { portion: 'Q2', itemId: 'pizza_cheese' },
          { portion: 'Q3', itemId: 'pizza_cheese' },
          { portion: 'Q4', itemId: 'pizza_cheese' },
        ]),
      ]),
    );
    expect([half, third, quarter].map((q) => q.lines[0]?.unitCents)).toEqual([2344, 2344, 2344]);
    expect(third.lines[0]?.itemName).toBe('⅓ Cheese Pizza / ⅓ Cheese Pizza / ⅓ Cheese Pizza');
    // Same pizza in every section: the winner is named by its portion.
    expect(third.lines[0]?.components[0]?.label).toBe(
      '⅓ Cheese Pizza / ⅓ Cheese Pizza / ⅓ Cheese Pizza (Large, priced as the third 1)',
    );
    const plain = ok(
      quote([
        sectioned('HALVES', [
          { portion: 'LEFT', itemId: 'pizza_cheese' },
          { portion: 'RIGHT', itemId: 'pizza_cheese' },
        ]),
      ]),
    );
    expect(plain.lines[0]?.components[0]?.label).toBe('½ Cheese Pizza / ½ Cheese Pizza (Large)');
    expect(plain.lines[0]?.baseNote).toBeUndefined();
  });

  it('adds whole-pizza toppings at full price on top of the winning section', () => {
    const r = ok(
      quote([
        sectioned(
          'QUARTERS',
          [
            { portion: 'Q1', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
            { portion: 'Q2', itemId: 'pizza_cheese' },
            { portion: 'Q3', itemId: 'pizza_cheese' },
            { portion: 'Q4', itemId: 'pizza_cheese' },
          ],
          { modifiers: [{ modifierId: 'extra_cheese' }, { modifierId: 'mushroom' }] },
        ),
      ]),
    );
    // 2189 + 155 (quarter pepperoni) + 310 (extra cheese) + 310 (whole mushroom)
    expect(r.lines[0]?.unitCents).toBe(2964);
    expect(r.lines[0]?.toppingCount).toBe(1.25);
  });

  it('refuses Personal splits, mixed styles and missing sections with precise paths', () => {
    const errs = (r: QuoteResult): string[] =>
      r.ok ? [] : r.errors.map((e) => `${e.code} ${e.path}: ${e.message}`);
    expect(
      errs(
        quote([
          sectioned(
            'HALVES',
            [
              { portion: 'LEFT', itemId: 'pizza_combination' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
            { variantId: 'personal' },
          ),
        ]),
      ),
    ).toEqual([
      'SECTIONS_INVALID lines.0.sections: Personal Cheese Pizza is sold whole only; it cannot be split',
    ]);
    expect(
      errs(
        quote([
          sectioned('THIRDS', [
            { portion: 'T1', itemId: 'pizza_cheese' },
            { portion: 'T2', itemId: 'pizza_cheese' },
            { portion: 'Q1', itemId: 'pizza_cheese' },
          ]),
        ]),
      ),
    ).toEqual([
      'SECTIONS_INVALID lines.0.sections.parts: A pizza split in thirds needs exactly the sections T1, T2, T3',
    ]);
    expect(
      errs(
        quote([
          sectioned('QUARTERS', [
            { portion: 'Q1', itemId: 'pizza_cheese' },
            { portion: 'Q2', itemId: 'pizza_cheese' },
          ]),
        ]),
      )[0],
    ).toContain('needs exactly the sections Q1, Q2, Q3, Q4');
    expect(
      errs(
        quote([
          sectioned(
            'HALVES',
            [
              { portion: 'LEFT', itemId: 'pizza_strawberry' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
            { variantId: 'medium' },
          ),
        ]),
      ),
    ).toEqual([
      'SECTIONS_INVALID lines.0.sections.parts.0.itemId: Strawberry Pizza does not come in Medium, so it cannot be part of one',
    ]);
  });
});

describe('free ranch (owner rule §5)', () => {
  it('counts one for the order with any pizza plus per-unit appetizer grants, with reasons', () => {
    const r = ok(
      quote([
        { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 2 },
        { lineId: 'w', itemId: 'wings_10', variantId: 'regular', quantity: 2 },
        { lineId: 't', itemId: 'garlic_twists', variantId: 'small' },
      ]),
    );
    expect(r.complimentary).toEqual([
      {
        ruleId: 'ranch',
        label: 'Ranch',
        quantity: 6,
        declined: false,
        reasons: [
          '1 with the pizza',
          '4 with 2 × Regular Buffalo Wings, 10 pc',
          '1 with Small Garlic Twists',
        ],
        // The order's one on the first pizza line; 2 × 2 on the wings line; 1 on the twists.
        sources: [
          { lineId: 'a', quantity: 1 },
          { lineId: 'w', quantity: 4 },
          { lineId: 't', quantity: 1 },
        ],
      },
    ]);
    // Owner, 2026-11-24: the explanation no longer names free items; it ends at the total.
    expect(r.explanation.some((l) => /free:|ranch/i.test(l))).toBe(false);
    expect(r.explanation.at(-1)).toMatch(/^Total \$/);
    expect(r.totalCents).toBe(
      2 * 2189 + 2 * 1699 + 499 + Math.round((2 * 2189 + 2 * 1699 + 499) * 0.0975),
    );
  });

  it('can be declined and never changes the money', () => {
    const base = ok(quote([{ lineId: 'a', itemId: 'pizza_cheese', variantId: 'large' }]));
    const declined = ok(
      quote([{ lineId: 'a', itemId: 'pizza_cheese', variantId: 'large' }], {
        declinedComplimentary: ['ranch'],
      }),
    );
    expect(base.complimentary[0]?.quantity).toBe(1);
    expect(declined.complimentary[0]).toMatchObject({ quantity: 0, declined: true });
    expect(declined.totalCents).toBe(base.totalCents);
    expect(declined.complimentary[0]?.sources).toEqual([]);
    // Owner, 2026-11-24: nothing about free items in the explanation, declined or not.
    expect(declined.explanation.some((l) => /ranch|declined/i.test(l))).toBe(false);
    // A salad always names its dressing (Q-67).
    const none = ok(
      quote([
        {
          lineId: 's',
          itemId: 'salad',
          variantId: 'regular',
          modifiers: [{ modifierId: 'ranch_dressing' }],
        },
      ]),
    );
    expect(none.complimentary).toEqual([]);
  });
});
