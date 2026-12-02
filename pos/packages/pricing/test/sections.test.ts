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

/**
 * Owner's note 8 (2026-11-25): "i added bacon to the hawaiian half of this large pizza, and
 * the price didn't change." A topping the customer adds to a specialty section costs the
 * partial price even when that section is not the dearest. A cheese or build-your-own section
 * that is not the dearest keeps its toppings at no charge (they are that section's build).
 */
describe('a topping added to a specialty section that is not the dearest (note 8)', () => {
  const comp = (r: QuoteOk, modifierId: string) =>
    r.lines[0]?.components.find((c) => c.modifierId === modifierId);
  /** Nine toppings: a build-your-own Large half at 2189 + 9 × 155 = 3584 beats a specialty's 3429. */
  const NINE = [
    'pepperoni',
    'salami',
    'sausage',
    'linguica',
    'ham',
    'mushroom',
    'bell_pepper',
    'black_olives',
    'red_onion',
  ];

  it("charges the owner's bacon on the Hawaiian half of a half Chicken Delight: 35.84", () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          { portion: 'LEFT', itemId: 'pizza_chicken_delight' },
          { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [{ modifierId: 'bacon' }] },
        ]),
      ]),
    );
    // Chicken Delight 3429 is dearer than Hawaiian 2809 + 155; the bacon still adds 155.
    expect(r.lines[0]?.unitCents).toBe(3584);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 155, portion: 'RIGHT' });
    expect(comp(r, 'bacon')?.label).not.toContain('covered');
    expect(r.lines[0]?.components[0]).toMatchObject({ kind: 'BASE', cents: 3429 });
  });

  it('charges the same bacon once when it is on the dearest half', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          {
            portion: 'LEFT',
            itemId: 'pizza_chicken_delight',
            modifiers: [{ modifierId: 'bacon' }],
          },
          { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
        ]),
      ]),
    );
    expect(r.lines[0]?.unitCents).toBe(3584);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 155, portion: 'LEFT' });
  });

  it('keeps the toppings of a build-your-own half that is not the dearest at no charge', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          { portion: 'LEFT', itemId: 'pizza_combination' },
          {
            portion: 'RIGHT',
            itemId: 'pizza_cheese',
            modifiers: [{ modifierId: 'pepperoni' }, { modifierId: 'bacon' }],
          },
        ]),
      ]),
    );
    // Cheese 2189 + 155 + 155 = 2499 < Combination 3429.
    expect(r.lines[0]?.unitCents).toBe(3429);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 0 });
    expect(comp(r, 'bacon')?.label).toContain('covered by the split price');
  });

  it('does the same in thirds: the Hawaiian third bacon costs 1.55, the pepperoni third is covered', () => {
    const r = ok(
      quote([
        sectioned('THIRDS', [
          { portion: 'T1', itemId: 'pizza_combination' },
          { portion: 'T2', itemId: 'pizza_hawaiian', modifiers: [{ modifierId: 'bacon' }] },
          { portion: 'T3', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
        ]),
      ]),
    );
    // Combination 3429 is the dearest; + bacon on the Hawaiian third 155 (FLAT_HALF).
    expect(r.lines[0]?.unitCents).toBe(3584);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 155, portion: 'T2' });
    expect(comp(r, 'pepperoni')).toMatchObject({ cents: 0, portion: 'T3' });
  });

  it('never drops when another topping goes on the cheaper specialty half: +155 each time', () => {
    const adds = ['bacon', 'pepperoni', 'salami', 'sausage', 'mushroom', 'black_olives'];
    const totals = [0, 1, 2, 3, 4, 5, 6].map(
      (k) =>
        ok(
          quote([
            sectioned('HALVES', [
              { portion: 'LEFT', itemId: 'pizza_chicken_delight' },
              {
                portion: 'RIGHT',
                itemId: 'pizza_hawaiian',
                modifiers: adds.slice(0, k).map((modifierId) => ({ modifierId })),
              },
            ]),
          ]),
        ).lines[0]?.unitCents,
    );
    // 3429 + 155 × k: the Hawaiian half competes as 2809 and its added toppings always cost.
    expect(totals).toEqual([3429, 3584, 3739, 3894, 4049, 4204, 4359]);
  });

  it('prices the k = 4 tie (Hawaiian 2809 + 620 = 3429) as 3429 + 620 = 4049', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          {
            portion: 'LEFT',
            itemId: 'pizza_hawaiian',
            modifiers: ['bacon', 'pepperoni', 'salami', 'sausage'].map((modifierId) => ({
              modifierId,
            })),
          },
          { portion: 'RIGHT', itemId: 'pizza_chicken_delight' },
        ]),
      ]),
    );
    expect(r.lines[0]?.unitCents).toBe(4049);
  });

  it('charges the added topping on both halves when both are specialties', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          {
            portion: 'LEFT',
            itemId: 'pizza_combination',
            modifiers: [{ modifierId: 'bacon' }],
          },
          { portion: 'RIGHT', itemId: 'pizza_hawaiian', modifiers: [{ modifierId: 'chicken' }] },
        ]),
      ]),
    );
    // Combination 3429 + 155 (bacon) + 155 (chicken on the Hawaiian half).
    expect(r.lines[0]?.unitCents).toBe(3739);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 155, portion: 'LEFT' });
    expect(comp(r, 'chicken')).toMatchObject({ cents: 155, portion: 'RIGHT' });
  });

  it('a build-your-own half dear enough to win still adds the specialty half topping', () => {
    const r = ok(
      quote([
        sectioned('HALVES', [
          {
            portion: 'LEFT',
            itemId: 'pizza_cheese',
            modifiers: NINE.map((modifierId) => ({ modifierId })),
          },
          { portion: 'RIGHT', itemId: 'pizza_combination', modifiers: [{ modifierId: 'bacon' }] },
        ]),
      ]),
    );
    // Build-your-own 2189 + 9 × 155 = 3584 beats Combination 3429; + bacon 155 = 3739.
    expect(r.lines[0]?.unitCents).toBe(3739);
    expect(comp(r, 'bacon')).toMatchObject({ cents: 155, portion: 'RIGHT' });
  });

  it("keeps Pesto Chicken's bacon answer free when that half is not the dearest", () => {
    // The bacon answer is the specialty's own forced question, not a topping the customer
    // adds; it is free on the real menu. Priced here to show it stays covered on a losing half.
    const priced = structuredClone(menu);
    const answer = priced.modifiers.find((m) => m.id === 'pc_bacon');
    if (answer === undefined) throw new Error('pc_bacon missing');
    answer.defaultPriceCents = 300;
    answer.pricesBySize = {};
    const r = ok(
      price(
        CartSchema.parse({
          lines: [
            sectioned('HALVES', [
              {
                portion: 'LEFT',
                itemId: 'pizza_pesto_chicken',
                modifiers: [{ modifierId: 'pc_bacon' }],
              },
              {
                portion: 'RIGHT',
                itemId: 'pizza_cheese',
                modifiers: NINE.map((modifierId) => ({ modifierId })),
              },
            ]),
          ],
        }),
        priced,
        ctx,
      ),
    );
    // Pesto Chicken 3429 + 150 = 3579 < build-your-own 2189 + 9 × 155 = 3584.
    expect(r.lines[0]?.unitCents).toBe(3584);
    expect(comp(r, 'pc_bacon')).toMatchObject({ cents: 0, portion: 'LEFT' });
    expect(r.lines[0]?.kitchen.modifiers).toContainEqual({
      label: 'BACON',
      portion: 'LEFT',
      action: 'ADD',
    });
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
