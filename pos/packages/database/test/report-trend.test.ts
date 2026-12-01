import { describe, expect, it } from 'vitest';
import type { Cart, MenuDocument, PricedLine } from '@cassidys/contracts';
import { ToppingTally } from '../src/reports/trend';
import { ToppingTally as SharedTally } from '../src/reports/toppings';

it('the trend report and the business summary share one topping tally', () => {
  expect(ToppingTally).toBe(SharedTally);
});

/**
 * Wave 10 trend report: the topping count on its own (the database parts are covered by
 * apps/api/test/report-trend-pg.test.ts with real orders). A two-topping specialty sold
 * two at a time, with one recipe topping taken off and the other made extra.
 */
const menu = {
  items: [
    {
      id: 'duo',
      categoryId: 'specialty',
      name: 'Duo',
      aliases: [],
      kind: 'PIZZA',
      taxCategoryId: 'food',
      variants: [],
      modifierGroupIds: [],
      recipe: { includedModifierIds: ['ham', 'onion'] },
    },
    {
      id: 'sticks',
      categoryId: 'sides',
      name: 'Sticks',
      aliases: [],
      kind: 'STANDARD',
      taxCategoryId: 'food',
      variants: [],
      modifierGroupIds: [],
    },
  ],
  modifiers: [
    { id: 'ham', name: 'Ham' },
    { id: 'onion', name: 'Onion' },
    { id: 'olive', name: 'Olive' },
    { id: 'crust_regular', name: 'Regular crust' },
  ],
  modifierGroups: [
    { id: 'crust', modifierIds: ['crust_regular'], portionable: false },
    { id: 'toppings', modifierIds: ['ham', 'onion', 'olive'], portionable: true },
  ],
} as unknown as Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>;

function priced(lineId: string, itemId: string, quantity: number, components: object[]) {
  return { lineId, itemId, quantity, components } as unknown as PricedLine;
}

describe('trend report: topping count', () => {
  it('weights portions, counts recipe toppings once, leaves removals and non-pizzas out', () => {
    const cart = {
      lines: [
        {
          lineId: 'a',
          itemId: 'duo',
          variantId: 'large',
          quantity: 2,
          modifiers: [
            { modifierId: 'onion', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
            { modifierId: 'ham', action: 'EXTRA', portion: 'WHOLE', quantity: 1 },
            { modifierId: 'olive', action: 'ADD', portion: 'LEFT', quantity: 1 },
          ],
        },
        { lineId: 'b', itemId: 'sticks', variantId: 'regular', quantity: 1, modifiers: [] },
      ],
    } as unknown as Cart;
    const lines = [
      priced('a', 'duo', 2, [
        { kind: 'BASE', label: 'Duo', cents: 2000 },
        // A crust default is not a topping; nor is a modifier in no group at all.
        { kind: 'INCLUDED', label: 'Regular crust', cents: 0, modifierId: 'crust_regular' },
        { kind: 'MODIFIER', label: 'Mystery', cents: 75, modifierId: 'mystery', action: 'ADD' },
        { kind: 'MODIFIER', label: 'No Onion', cents: 0, modifierId: 'onion', action: 'REMOVE' },
        { kind: 'MODIFIER', label: 'Extra Ham', cents: 150, modifierId: 'ham', action: 'EXTRA' },
        {
          kind: 'MODIFIER',
          label: 'Olive (left)',
          cents: 100,
          modifierId: 'olive',
          action: 'ADD',
          portion: 'LEFT',
        },
      ]),
      priced('b', 'sticks', 1, [
        { kind: 'MODIFIER', label: 'Ranch', cents: 50, modifierId: 'ranch', action: 'ADD' },
      ]),
    ];
    const tally = new ToppingTally();
    tally.addOrder(cart, lines, menu);
    expect(tally.top(20)).toEqual([
      // Extra ham on a pizza that comes with ham: one ham per pizza, not two.
      {
        modifierId: 'ham',
        name: 'Ham',
        timesHundredths: 200,
        includedHundredths: 0,
        chargedCents: 300,
      },
      {
        modifierId: 'olive',
        name: 'Olive',
        timesHundredths: 100,
        includedHundredths: 0,
        chargedCents: 200,
      },
    ]);
  });

  it('a removal on one half takes that half of a recipe topping off', () => {
    const cart = {
      lines: [
        {
          lineId: 'a',
          itemId: 'duo',
          variantId: 'large',
          quantity: 1,
          modifiers: [{ modifierId: 'onion', action: 'REMOVE', portion: 'LEFT', quantity: 1 }],
        },
      ],
    } as unknown as Cart;
    const tally = new ToppingTally();
    tally.addOrder(cart, [priced('a', 'duo', 1, [])], menu);
    expect(
      tally.top(20).map((t) => [t.modifierId, t.timesHundredths, t.includedHundredths]),
    ).toEqual([
      ['ham', 100, 100],
      ['onion', 50, 50],
    ]);
  });

  it('a topping on the whole of a split pizza is one pizza of it, not the half recipe on top', () => {
    // Half Duo (ham, onion), half plain; extra ham on the whole pizza. The plain pizza
    // (`plain`) has no recipe. Ham: one whole pizza, the customer's (not 1.5).
    const withPlain = {
      ...menu,
      items: [
        ...menu.items,
        {
          id: 'plain',
          categoryId: 'pizza',
          name: 'Plain',
          aliases: [],
          kind: 'PIZZA',
          taxCategoryId: 'food',
          variants: [],
          modifierGroupIds: [],
        },
      ],
    } as unknown as Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>;
    const cart = {
      lines: [
        {
          lineId: 'a',
          itemId: 'plain',
          variantId: 'large',
          quantity: 1,
          modifiers: [{ modifierId: 'ham', action: 'EXTRA', portion: 'WHOLE', quantity: 1 }],
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'duo', modifiers: [] },
              { portion: 'RIGHT', itemId: 'plain', modifiers: [] },
            ],
          },
        },
      ],
    } as unknown as Cart;
    const tally = new ToppingTally();
    tally.addOrder(
      cart,
      [
        priced('a', 'plain', 1, [
          {
            kind: 'MODIFIER',
            label: 'Extra Ham',
            cents: 150,
            modifierId: 'ham',
            action: 'EXTRA',
            portion: 'WHOLE',
          },
        ]),
      ],
      withPlain,
    );
    expect(
      tally.top(20).map((t) => [t.modifierId, t.timesHundredths, t.includedHundredths]),
    ).toEqual([
      ['ham', 100, 0],
      ['onion', 50, 50],
    ]);
    // The business summary reads the same tally: the same ham, all the customer's.
    // (RPT-S2's dollars and group breakdown need a full line; report-selbysoft.test.ts.)
    const { chargedCents, groups, ...ham } = tally.rows().find((r) => r.modifierId === 'ham') ?? {};
    expect(chargedCents).toBe(150);
    expect(groups?.reduce((s, g) => s + g.timesTwelfths, 0)).toBe(12);
    expect(ham).toEqual({
      modifierId: 'ham',
      name: 'Ham',
      timesTwelfths: 12,
      recipeTwelfths: 0,
      addedTwelfths: 12,
      extraTwelfths: 12,
      lightTwelfths: 0,
      removedTwelfths: 0,
    });
  });
});
