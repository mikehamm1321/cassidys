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

/** A Large split pizza: whole-pizza modifiers on the line, left/right section pizzas. */
const splitQuote = (
  lineMods: object[],
  left: { itemId: string; modifiers?: object[] },
  right: { itemId: string; modifiers?: object[] } = { itemId: 'pizza_cheese' },
) =>
  price(
    CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'large',
          modifiers: lineMods,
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
    cassidysMenu('loc_hub'),
    ctx,
  );
const codesAndPaths = (q: ReturnType<typeof quote>) =>
  q.ok ? [] : q.errors.map((e) => [e.code, e.path]);

// Risk R-19 / audit A1-03: the same topping WHOLE plus a part of the pizza was charged twice
// (Large Cheese: whole pepperoni 2499, whole + left 2654). One topping covers each part of a
// pizza once; more of it is Extra or Double.
describe('a topping on overlapping parts of one pizza (R-19)', () => {
  it('WHOLE then LEFT is refused, pointing at the second one', () => {
    expect(quote([{ modifierId: 'pepperoni' }]).ok).toBe(true);
    const q = quote([{ modifierId: 'pepperoni' }, { modifierId: 'pepperoni', portion: 'LEFT' }]);
    expect(codesAndPaths(q)).toEqual([['INVALID_ACTION', 'lines.0.modifiers.1.modifierId']]);
    if (!q.ok) expect(q.errors[0]?.message).toMatch(/Pepperoni is already on this pizza/);
  });

  it('RIGHT then WHOLE is refused too, whatever the actions', () => {
    const q = quote([
      { modifierId: 'pepperoni', portion: 'RIGHT', action: 'EXTRA' },
      { modifierId: 'pepperoni', action: 'LIGHT' },
    ]);
    expect(codesAndPaths(q)).toEqual([['INVALID_ACTION', 'lines.0.modifiers.1.modifierId']]);
  });

  it('WHOLE plus LEFT plus RIGHT is refused once per extra part', () => {
    const q = quote([
      { modifierId: 'pepperoni' },
      { modifierId: 'pepperoni', portion: 'LEFT' },
      { modifierId: 'pepperoni', portion: 'RIGHT' },
    ]);
    expect(codesAndPaths(q)).toEqual([
      ['INVALID_ACTION', 'lines.0.modifiers.1.modifierId'],
      ['INVALID_ACTION', 'lines.0.modifiers.2.modifierId'],
    ]);
  });

  it('a half with a quarter or a third of the same topping is refused (the parts can overlap)', () => {
    const halfAndQuarter = quote([
      { modifierId: 'pepperoni', portion: 'LEFT' },
      { modifierId: 'pepperoni', portion: 'Q1' },
    ]);
    expect(codesAndPaths(halfAndQuarter)).toEqual([
      ['INVALID_ACTION', 'lines.0.modifiers.1.modifierId'],
    ]);
    expect(
      quote([
        { modifierId: 'pepperoni', portion: 'T1' },
        { modifierId: 'pepperoni', portion: 'Q2' },
      ]).ok,
    ).toBe(false);
  });

  it('different parts of one kind stay allowed: quarters, thirds, halves', () => {
    expect(
      quote([
        { modifierId: 'pepperoni', portion: 'Q1' },
        { modifierId: 'pepperoni', portion: 'Q3' },
      ]).ok,
    ).toBe(true);
    expect(
      quote([
        { modifierId: 'pepperoni', portion: 'T1' },
        { modifierId: 'pepperoni', portion: 'T2' },
      ]).ok,
    ).toBe(true);
    expect(
      quote([
        { modifierId: 'pepperoni', portion: 'LEFT', action: 'EXTRA' },
        { modifierId: 'mushroom', portion: 'LEFT' },
        { modifierId: 'pepperoni', portion: 'RIGHT' },
      ]).ok,
    ).toBe(true);
  });

  it('Extra, Light and Remove on a specialty recipe topping keep working', () => {
    const combo = (modifiers: object[]) =>
      price(
        CartSchema.parse({
          lines: [{ itemId: 'pizza_combination', variantId: 'large', modifiers }],
        }),
        cassidysMenu('loc_hub'),
        ctx,
      );
    expect(combo([{ modifierId: 'pepperoni', action: 'EXTRA' }]).ok).toBe(true);
    expect(combo([{ modifierId: 'pepperoni', action: 'LIGHT', portion: 'LEFT' }]).ok).toBe(true);
    expect(combo([{ modifierId: 'pepperoni', action: 'REMOVE' }]).ok).toBe(true);
    expect(
      combo([
        { modifierId: 'pepperoni', action: 'REMOVE', portion: 'LEFT' },
        { modifierId: 'pepperoni', action: 'EXTRA', portion: 'RIGHT' },
      ]).ok,
    ).toBe(true);
  });

  it('on a split pizza, the same topping on the whole and in a section is refused', () => {
    const q = splitQuote([{ modifierId: 'pepperoni' }], {
      itemId: 'pizza_cheese',
      modifiers: [{ modifierId: 'pepperoni' }],
    });
    expect(codesAndPaths(q)).toEqual([
      ['INVALID_ACTION', 'lines.0.sections.parts.0.modifiers.0.modifierId'],
    ]);
    if (!q.ok) expect(q.errors[0]?.message).toMatch(/Pepperoni is already on the whole pizza/);
  });

  it('on a split pizza, a whole topping plus a different one in a section stays allowed', () => {
    expect(
      splitQuote([{ modifierId: 'pepperoni' }], {
        itemId: 'pizza_cheese',
        modifiers: [{ modifierId: 'mushroom' }],
      }).ok,
    ).toBe(true);
    // A whole topping beside a section pizza whose recipe has it is not a second pick.
    expect(splitQuote([{ modifierId: 'pepperoni' }], { itemId: 'pizza_combination' }).ok).toBe(
      true,
    );
    // The same topping in two different sections is fine.
    expect(
      splitQuote(
        [],
        { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
        { itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
      ).ok,
    ).toBe(true);
  });
});
