import {
  CASSIDYS_ADD_ON,
  CASSIDYS_CHEESE,
  CASSIDYS_HAWAIIAN,
  CASSIDYS_SPECIALTY,
} from '@cassidys/testing';

/**
 * M7-T10 test-call harness: scripted phone-order scenarios against the hub's AI routes,
 * on Cassidy's real menu fixture (cassidysMenuInput). Each scenario is what a caller
 * says, the calls a well-behaved agent makes for it, and what the hub must end with:
 * the kitchen ticket exactly as asked (hand-written here, not derived from the engine),
 * a clarification for the caller, or a refusal. See docs/specifications/AI_ORDERS.md.
 *
 * Ticket lines read `[N× ]<size> <item>[: <mod>, <mod>…][ — <note>]`, modifiers sorted,
 * portions as `(LEFT)`, `(Q1)`…; untouched group defaults (regular crust, sauced wings,
 * chips) are left out.
 */

export interface Mod {
  modifierId: string;
  action?: 'ADD' | 'REMOVE' | 'LIGHT' | 'EXTRA' | 'DOUBLE' | 'SUBSTITUTE' | 'ON_SIDE';
  portion?: 'WHOLE' | 'LEFT' | 'RIGHT' | 'T1' | 'T2' | 'T3' | 'Q1' | 'Q2' | 'Q3' | 'Q4';
  replacesModifierId?: string;
}
export interface Section {
  portion: 'LEFT' | 'RIGHT' | 'T1' | 'T2' | 'T3' | 'Q1' | 'Q2' | 'Q3' | 'Q4';
  itemId: string;
  modifiers?: Mod[];
}
export interface Line {
  /** `@N`: the id of line N of the order as the hub last answered it. */
  lineId?: string;
  itemId: string;
  variantId: string;
  quantity?: number;
  modifiers?: Mod[];
  sections?: { style: 'HALVES' | 'THIRDS' | 'QUARTERS'; parts: Section[] };
  note?: string;
}

export type Kind =
  | 'common'
  | 'toppings'
  | 'halves'
  | 'sides'
  | 'mixed'
  | 'changes'
  | 'ambiguous'
  | 'coupons'
  | 'fulfillment'
  | 'price-tricks';

export type Step =
  | {
      do: 'quote' | 'create';
      lines: Line[];
      fulfillment?: Record<string, unknown>;
      /** Fields an agent must never send (coupons, a discount) put on the cart. */
      cartExtra?: Record<string, unknown>;
    }
  | { do: 'revise'; lines: Line[] }
  | { do: 'cancel'; reason: string };

export type Expectation =
  | {
      kind: 'order';
      status: 'WAITING_FOR_STAFF' | 'CANCELLED';
      ticket: string[];
      /** Hub subtotal, from the owner's price list (cassidys-menu.ts constants). */
      subtotalCents?: number;
    }
  | {
      kind: 'clarify';
      code: string;
      path?: string;
      /** An option id the clarification must offer the caller. */
      offers?: string;
    }
  | { kind: 'refused'; status: number; code?: string };

export interface Scenario {
  id: string;
  kind: Kind;
  /** What the caller said. */
  says: string;
  steps: Step[];
  expect: Expectation;
}

type Size = 'personal' | 'small' | 'medium' | 'large' | 'xlarge';
const SIZES: Size[] = ['personal', 'small', 'medium', 'large', 'xlarge'];
const SIZE_NAME: Record<Size, string> = {
  personal: 'Personal',
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
  xlarge: 'Extra Large',
};
const SPOKEN: Record<Size, string> = { ...SIZE_NAME, xlarge: 'extra large' };
const pizza = (itemId: string, variantId: string, extra: Partial<Line> = {}): Line => ({
  itemId,
  variantId,
  quantity: 1,
  ...extra,
});
const one = (itemId: string, extra: Partial<Line> = {}): Line => ({
  itemId,
  variantId: 'regular',
  ...extra,
});
const placed = (ticket: string[], subtotalCents?: number): Expectation => ({
  kind: 'order',
  status: 'WAITING_FOR_STAFF',
  ticket,
  ...(subtotalCents === undefined ? {} : { subtotalCents }),
});
const order = (
  id: string,
  kind: Kind,
  says: string,
  lines: Line[],
  ticket: string[],
  subtotalCents?: number,
): Scenario => ({
  id: `${kind}-${id}`,
  kind,
  says,
  steps: [{ do: 'create', lines }],
  expect: placed(ticket, subtotalCents),
});

function common(): Scenario[] {
  const specialties: [string, string, string, Record<Size, number>][] = [
    ['pizza_cheese', 'Cheese Pizza', 'cheese pizza', CASSIDYS_CHEESE],
    ['pizza_combination', 'Combination', 'combination', CASSIDYS_SPECIALTY],
    ['pizza_hawaiian', 'Hawaiian', 'Hawaiian', CASSIDYS_HAWAIIAN],
    ['pizza_veggie_delight', 'Veggie Delight', 'veggie delight', CASSIDYS_SPECIALTY],
    ['pizza_bbq', 'BBQ', 'BBQ pizza', CASSIDYS_SPECIALTY],
    ['pizza_all_meat', 'All Meat Combo', 'all meat combo', CASSIDYS_SPECIALTY],
    ['pizza_pesto_lovers', 'Pesto Lovers Delight', 'pesto lovers', CASSIDYS_SPECIALTY],
    ['pizza_mexican_combo', 'Mexican Combo', 'Mexican combo', CASSIDYS_SPECIALTY],
  ];
  return specialties.flatMap(([itemId, name, word, prices], i) =>
    SIZES.map((size, j) => {
      const two = (i + j) % 3 === 0;
      return order(
        `${itemId}-${size}`,
        'common',
        `${two ? 'Two' : 'A'} ${SPOKEN[size]} ${word}${two ? 's' : ''}, pickup.`,
        [pizza(itemId, size, { quantity: two ? 2 : 1 })],
        [`${two ? '2× ' : ''}${SIZE_NAME[size]} ${name}`],
        prices[size] * (two ? 2 : 1),
      );
    }),
  );
}

function toppings(): Scenario[] {
  const large = (
    id: string,
    says: string,
    itemId: string,
    modifiers: Mod[],
    ticket: string,
    subtotalCents?: number,
  ) =>
    order(id, 'toppings', says, [pizza(itemId, 'large', { modifiers })], [ticket], subtotalCents);
  const top = CASSIDYS_ADD_ON.large;
  return [
    large(
      'pepperoni',
      'Large pepperoni.',
      'pizza_cheese',
      [{ modifierId: 'pepperoni' }],
      'Large Cheese Pizza: Pepperoni',
      CASSIDYS_CHEESE.large + top,
    ),
    large(
      'pep-mush',
      'Large pepperoni and mushroom.',
      'pizza_cheese',
      [{ modifierId: 'pepperoni' }, { modifierId: 'mushroom' }],
      'Large Cheese Pizza: Mushroom, Pepperoni',
      CASSIDYS_CHEESE.large + 2 * top,
    ),
    large(
      'three',
      'Large sausage, olives and bell pepper.',
      'pizza_cheese',
      [{ modifierId: 'sausage' }, { modifierId: 'black_olives' }, { modifierId: 'bell_pepper' }],
      'Large Cheese Pizza: Bell Pepper, Black Olives, Sausage',
      CASSIDYS_CHEESE.large + 3 * top,
    ),
    large(
      'extra-pep',
      'Large with extra pepperoni.',
      'pizza_cheese',
      [{ modifierId: 'pepperoni', action: 'EXTRA' }],
      'Large Cheese Pizza: XTRA Pepperoni',
    ),
    large(
      'light-mush',
      'Large with light mushrooms.',
      'pizza_cheese',
      [{ modifierId: 'mushroom', action: 'LIGHT' }],
      'Large Cheese Pizza: LIGHT Mushroom',
    ),
    large(
      'ham-pine',
      'Large ham and pineapple.',
      'pizza_cheese',
      [{ modifierId: 'ham' }, { modifierId: 'pineapple' }],
      'Large Cheese Pizza: Ham, Pineapple',
      CASSIDYS_CHEESE.large + 2 * top,
    ),
    large(
      'chicken-garlic',
      'Large chicken and fresh garlic.',
      'pizza_cheese',
      [{ modifierId: 'chicken' }, { modifierId: 'garlic' }],
      'Large Cheese Pizza: Chicken, GARLIC',
    ),
    // Wave 17: beef is not served (the poster's toppings); linguica, a meat at the same price.
    large(
      'linguica-onion',
      'Large linguica and white onion.',
      'pizza_cheese',
      [{ modifierId: 'linguica' }, { modifierId: 'white_onion' }],
      'Large Cheese Pizza: DICED ONION, Linguica',
    ),
    large(
      'pan',
      'Large pan crust pepperoni.',
      'pizza_cheese',
      [{ modifierId: 'crust_pan' }, { modifierId: 'pepperoni' }],
      'Large Cheese Pizza: PAN, Pepperoni',
      CASSIDYS_CHEESE.large + 2 * top,
    ),
    large(
      'no-sauce',
      'Large cheese, no sauce.',
      'pizza_cheese',
      [{ modifierId: 'no_sauce' }],
      'Large Cheese Pizza: No sauce',
      CASSIDYS_CHEESE.large,
    ),
    large(
      'extra-cheese',
      'Large cheese with extra cheese.',
      'pizza_cheese',
      [{ modifierId: 'extra_cheese' }],
      'Large Cheese Pizza: XTRA CHZ',
    ),
    large(
      'combo-no-olives',
      'Large combination, no black olives.',
      'pizza_combination',
      [{ modifierId: 'black_olives', action: 'REMOVE' }],
      'Large Combination: NO BLACK OLIVES',
      // §3.5: leaving a topping off a specialty does not lower the price.
      CASSIDYS_SPECIALTY.large,
    ),
    large(
      'hawaiian-jalapeno',
      'Large Hawaiian, add jalapeño.',
      'pizza_hawaiian',
      [{ modifierId: 'jalapeno' }],
      'Large Hawaiian: Jalapeño',
      CASSIDYS_HAWAIIAN.large + top,
    ),
    large(
      'hawaiian-swap',
      'Large Hawaiian, bacon instead of ham.',
      'pizza_hawaiian',
      [{ modifierId: 'bacon', action: 'SUBSTITUTE', replacesModifierId: 'ham' }],
      'Large Hawaiian: NO HAM, SUB Bacon',
    ),
    large(
      'light-sauce',
      'Large pepperoni, go light on the sauce.',
      'pizza_cheese',
      [{ modifierId: 'pepperoni' }, { modifierId: 'light_sauce' }],
      'Large Cheese Pizza: Light sauce, Pepperoni',
    ),
  ];
}

function halves(): Scenario[] {
  const half = CASSIDYS_ADD_ON.large / 2;
  const split = (style: 'HALVES' | 'THIRDS' | 'QUARTERS', parts: Section[]) => ({
    sections: { style, parts },
  });
  return [
    order(
      'left-pep',
      'halves',
      'Large, pepperoni on the left half only.',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [{ modifierId: 'pepperoni', portion: 'LEFT' }],
        }),
      ],
      ['Large Cheese Pizza: Pepperoni (LEFT)'],
      CASSIDYS_CHEESE.large + half,
    ),
    order(
      'pep-mush',
      'halves',
      'Large, pepperoni on the left, mushrooms on the right.',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [
            { modifierId: 'pepperoni', portion: 'LEFT' },
            { modifierId: 'mushroom', portion: 'RIGHT' },
          ],
        }),
      ],
      ['Large Cheese Pizza: Mushroom (RIGHT), Pepperoni (LEFT)'],
      CASSIDYS_CHEESE.large + 2 * half,
    ),
    order(
      'whole-and-half',
      'halves',
      'Medium, sausage all over and olives on half.',
      [
        pizza('pizza_cheese', 'medium', {
          modifiers: [{ modifierId: 'sausage' }, { modifierId: 'black_olives', portion: 'RIGHT' }],
        }),
      ],
      ['Medium Cheese Pizza: Black Olives (RIGHT), Sausage'],
    ),
    order(
      'combo-hawaiian',
      'halves',
      'Large, half combination, half Hawaiian.',
      [
        pizza(
          'pizza_cheese',
          'large',
          split('HALVES', [
            { portion: 'LEFT', itemId: 'pizza_combination' },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
          ]),
        ),
      ],
      ['Large ½ Combination / ½ Hawaiian'],
      // ADR-0011: the dearest section prices the pizza.
      CASSIDYS_SPECIALTY.large,
    ),
    order(
      'cheese-pep-veggie',
      'halves',
      'Extra large, half pepperoni, half veggie delight.',
      [
        pizza(
          'pizza_cheese',
          'xlarge',
          split('HALVES', [
            { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
            { portion: 'RIGHT', itemId: 'pizza_veggie_delight' },
          ]),
        ),
      ],
      ['Extra Large ½ Cheese Pizza / ½ Veggie Delight: Pepperoni (LEFT)'],
      CASSIDYS_SPECIALTY.xlarge,
    ),
    order(
      'medium-halves',
      'halves',
      'Medium, half Hawaiian, half BBQ.',
      [
        pizza(
          'pizza_cheese',
          'medium',
          split('HALVES', [
            { portion: 'LEFT', itemId: 'pizza_hawaiian' },
            { portion: 'RIGHT', itemId: 'pizza_bbq' },
          ]),
        ),
      ],
      ['Medium ½ Hawaiian / ½ BBQ'],
      // The dearer half (BBQ) prices it, though the caller named Hawaiian first.
      CASSIDYS_SPECIALTY.medium,
    ),
    order(
      'thirds',
      'halves',
      'Large in thirds: cheese, combination, Hawaiian.',
      [
        pizza(
          'pizza_cheese',
          'large',
          split('THIRDS', [
            { portion: 'T1', itemId: 'pizza_cheese' },
            { portion: 'T2', itemId: 'pizza_combination' },
            { portion: 'T3', itemId: 'pizza_hawaiian' },
          ]),
        ),
      ],
      ['Large ⅓ Cheese Pizza / ⅓ Combination / ⅓ Hawaiian'],
      CASSIDYS_SPECIALTY.large,
    ),
    order(
      'quarters',
      'halves',
      'Extra large in quarters: cheese, BBQ, Hawaiian, combination.',
      [
        pizza(
          'pizza_cheese',
          'xlarge',
          split('QUARTERS', [
            { portion: 'Q1', itemId: 'pizza_cheese' },
            { portion: 'Q2', itemId: 'pizza_bbq' },
            { portion: 'Q3', itemId: 'pizza_hawaiian' },
            { portion: 'Q4', itemId: 'pizza_combination' },
          ]),
        ),
      ],
      ['Extra Large ¼ Cheese Pizza / ¼ BBQ / ¼ Hawaiian / ¼ Combination'],
      CASSIDYS_SPECIALTY.xlarge,
    ),
    order(
      'whole-extra-cheese',
      'halves',
      'Large, half Hawaiian half cheese, extra cheese on the whole thing.',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [{ modifierId: 'extra_cheese' }],
          ...split('HALVES', [
            { portion: 'LEFT', itemId: 'pizza_hawaiian' },
            { portion: 'RIGHT', itemId: 'pizza_cheese' },
          ]),
        }),
      ],
      ['Large ½ Hawaiian / ½ Cheese Pizza: XTRA CHZ'],
    ),
    order(
      'small-halves',
      'halves',
      'Small, half pepperoni, half sausage.',
      [
        pizza('pizza_cheese', 'small', {
          modifiers: [
            { modifierId: 'pepperoni', portion: 'LEFT' },
            { modifierId: 'sausage', portion: 'RIGHT' },
          ],
        }),
      ],
      ['Small Cheese Pizza: Pepperoni (LEFT), Sausage (RIGHT)'],
    ),
    order(
      'quarter-topping',
      'halves',
      'Large, pepperoni on one quarter.',
      [pizza('pizza_cheese', 'large', { modifiers: [{ modifierId: 'pepperoni', portion: 'Q1' }] })],
      ['Large Cheese Pizza: Pepperoni (Q1)'],
    ),
    order(
      'two-split',
      'halves',
      'Two large, each half pepperoni half mushroom.',
      [
        pizza('pizza_cheese', 'large', {
          quantity: 2,
          modifiers: [
            { modifierId: 'pepperoni', portion: 'LEFT' },
            { modifierId: 'mushroom', portion: 'RIGHT' },
          ],
        }),
      ],
      ['2× Large Cheese Pizza: Mushroom (RIGHT), Pepperoni (LEFT)'],
      2 * (CASSIDYS_CHEESE.large + 2 * half),
    ),
  ];
}

function sides(): Scenario[] {
  const s = (id: string, says: string, line: Line, ticket: string, subtotalCents?: number) =>
    order(id, 'sides', says, [line], [ticket], subtotalCents);
  return [
    s(
      'wings-5-no-sauce',
      'Five wings, no sauce.',
      one('wings_5', { modifiers: [{ modifierId: 'wings_no_sauce' }] }),
      'Buffalo Wings, 5 pc: No sauce',
      899,
    ),
    s('wings-10', 'Ten wings.', one('wings_10'), 'Buffalo Wings, 10 pc', 1699),
    s(
      'wings-side',
      'Ten wings, sauce on the side.',
      one('wings_10', { modifiers: [{ modifierId: 'wings_sauce_on_side' }] }),
      'Buffalo Wings, 10 pc: Sauce on the side',
    ),
    s(
      'garlic-bread-cheese',
      'Garlic bread with cheese.',
      one('garlic_bread', { modifiers: [{ modifierId: 'bread_add_cheese' }] }),
      'Garlic Bread: Add cheese',
      399 + 100,
    ),
    s(
      'breadsticks',
      'Three orders of bread sticks.',
      one('breadsticks', { quantity: 3 }),
      '3× Bread Sticks',
      3 * 849,
    ),
    s(
      'salad-ranch',
      'A salad with ranch.',
      one('salad', { modifiers: [{ modifierId: 'ranch_dressing' }] }),
      'Salad: Ranch',
      979,
    ),
    s(
      'pastrami',
      // Wave 17: the side salad asks its dressing (forced), so the caller names one.
      'Pastrami sandwich with a side salad, thousand island, and Swiss.',
      one('sandwich_pastrami', {
        modifiers: [
          { modifierId: 'side_salad' },
          { modifierId: 'thousand_island' },
          { modifierId: 'sw_swiss' },
        ],
      }),
      'Pastrami Sandwich: Side green salad, Swiss cheese, Thousand Island',
      989,
    ),
    s(
      'turkey',
      'Turkey sandwich with a side salad, Italian dressing, no cheese.',
      one('sandwich_turkey', {
        modifiers: [
          { modifierId: 'side_salad' },
          { modifierId: 'italian_dressing' },
          { modifierId: 'sw_no_cheese' },
        ],
      }),
      'Turkey Sandwich: Italian, No cheese, Side green salad',
    ),
    s(
      'two-liter',
      'A two liter of Diet Coke.',
      one('soda_2l', { modifiers: [{ modifierId: 'diet_coke' }] }),
      '2 Liter Soda: Diet Coke',
      499,
    ),
    s(
      'bottle',
      'A bottle of Sprite.',
      one('soda_16oz', { modifiers: [{ modifierId: 'sprite' }] }),
      '16 oz Bottled Soda: Sprite',
      269,
    ),
    s(
      'twists',
      'Large garlic twists.',
      { itemId: 'garlic_twists', variantId: 'large' },
      'Large Garlic Twists',
      899,
    ),
  ];
}

function mixed(): Scenario[] {
  return [
    order(
      'family',
      'mixed',
      'Large combination, ten wings and a two liter of Coke.',
      [
        pizza('pizza_combination', 'large'),
        one('wings_10'),
        one('soda_2l', { modifiers: [{ modifierId: 'coke' }] }),
      ],
      ['Large Combination', '2 Liter Soda: Coke', 'Buffalo Wings, 10 pc'],
      CASSIDYS_SPECIALTY.large + 1699 + 499,
    ),
    order(
      'two-pizzas',
      'mixed',
      'A large pepperoni and a medium Hawaiian.',
      [
        pizza('pizza_cheese', 'large', { modifiers: [{ modifierId: 'pepperoni' }] }),
        pizza('pizza_hawaiian', 'medium'),
      ],
      ['Large Cheese Pizza: Pepperoni', 'Medium Hawaiian'],
      CASSIDYS_CHEESE.large + CASSIDYS_ADD_ON.large + CASSIDYS_HAWAIIAN.medium,
    ),
    order(
      'lunch',
      'mixed',
      'Personal cheese pizza and a bottle of Coke.',
      [
        pizza('pizza_cheese', 'personal'),
        one('soda_16oz', { modifiers: [{ modifierId: 'coke' }] }),
      ],
      ['Personal Cheese Pizza', '16 oz Bottled Soda: Coke'],
      CASSIDYS_CHEESE.personal + 269,
    ),
    order(
      'sandwiches',
      'mixed',
      'Ham sandwich with American and a salami sandwich with Swiss, both with chips.',
      [
        one('sandwich_ham', {
          modifiers: [{ modifierId: 'side_chips' }, { modifierId: 'sw_american' }],
        }),
        one('sandwich_salami', {
          modifiers: [{ modifierId: 'side_chips' }, { modifierId: 'sw_swiss' }],
        }),
      ],
      ['Ham Sandwich: American cheese, Chips', 'Salami Sandwich: Chips, Swiss cheese'],
      2 * 989,
    ),
    order(
      'party',
      'mixed',
      'Two extra large all meat, garlic bread and two two-liters of Sprite.',
      [
        pizza('pizza_all_meat', 'xlarge', { quantity: 2 }),
        one('garlic_bread'),
        one('soda_2l', { quantity: 2, modifiers: [{ modifierId: 'sprite' }] }),
      ],
      ['2× Extra Large All Meat Combo', '2× 2 Liter Soda: Sprite', 'Garlic Bread'],
      2 * CASSIDYS_SPECIALTY.xlarge + 399 + 2 * 499,
    ),
    order(
      'note',
      'mixed',
      'Large pepperoni, well done, and bread sticks.',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [{ modifierId: 'pepperoni' }],
          note: 'well done',
        }),
        one('breadsticks'),
      ],
      ['Large Cheese Pizza: Pepperoni — well done', 'Bread Sticks'],
    ),
  ];
}

function changes(): Scenario[] {
  const first = pizza('pizza_cheese', 'large', { modifiers: [{ modifierId: 'pepperoni' }] });
  const kept = { ...first, lineId: '@0' };
  const wings = one('wings_5');
  const pep = 'Large Cheese Pizza: Pepperoni';
  const change = (id: string, says: string, steps: Step[], expect: Expectation): Scenario => ({
    id: `changes-${id}`,
    kind: 'changes',
    says,
    steps: [{ do: 'create', lines: [first] }, ...steps],
    expect,
  });
  return [
    change(
      'size',
      'Large pepperoni… actually make it a medium.',
      [{ do: 'revise', lines: [{ ...kept, variantId: 'medium' }] }],
      placed(['Medium Cheese Pizza: Pepperoni'], CASSIDYS_CHEESE.medium + CASSIDYS_ADD_ON.medium),
    ),
    change(
      'add-line',
      'Large pepperoni… and add five wings.',
      [{ do: 'revise', lines: [kept, wings] }],
      placed([pep, 'Buffalo Wings, 5 pc']),
    ),
    change(
      'remove-line',
      'Large pepperoni and wings… no, skip the wings.',
      [
        { do: 'revise', lines: [kept, wings] },
        { do: 'revise', lines: [kept] },
      ],
      placed([pep], CASSIDYS_CHEESE.large + CASSIDYS_ADD_ON.large),
    ),
    change(
      'quantity',
      'Large pepperoni… make that two.',
      [{ do: 'revise', lines: [{ ...kept, quantity: 2 }] }],
      placed([`2× ${pep}`]),
    ),
    change(
      'add-topping',
      'Large pepperoni… and add mushrooms to it.',
      [
        {
          do: 'revise',
          lines: [
            { ...kept, modifiers: [{ modifierId: 'pepperoni' }, { modifierId: 'mushroom' }] },
          ],
        },
      ],
      placed(['Large Cheese Pizza: Mushroom, Pepperoni']),
    ),
    change(
      'swap-item',
      'Large pepperoni… actually a large Hawaiian instead.',
      [{ do: 'revise', lines: [pizza('pizza_hawaiian', 'large')] }],
      placed(['Large Hawaiian'], CASSIDYS_HAWAIIAN.large),
    ),
    change(
      'cancel',
      'Large pepperoni… never mind, cancel it.',
      [{ do: 'cancel', reason: 'Caller changed their mind' }],
      { kind: 'order', status: 'CANCELLED', ticket: [pep] },
    ),
    change(
      'revise-after-cancel',
      'Cancel it… wait, add wings.',
      [
        { do: 'cancel', reason: 'Caller changed their mind' },
        { do: 'revise', lines: [kept, wings] },
      ],
      { kind: 'refused', status: 409 },
    ),
  ];
}

function ambiguous(): Scenario[] {
  const ask = (
    id: string,
    says: string,
    step: 'quote' | 'create',
    lines: Line[],
    expect: { code: string; path?: string; offers?: string },
  ): Scenario => ({
    id: `ambiguous-${id}`,
    kind: 'ambiguous',
    says,
    steps: [{ do: step, lines }],
    expect: { kind: 'clarify', ...expect },
  });
  return [
    ask(
      'item-name',
      'A large… pepperoni pizza thing.',
      'quote',
      [pizza('pepperoni_pizza', 'large')],
      {
        code: 'ITEM_UNKNOWN',
        path: 'lines.0.itemId',
      },
    ),
    ask('bread-sticks', 'Bread sticks.', 'create', [one('bread_sticks')], {
      code: 'ITEM_UNKNOWN',
      path: 'lines.0.itemId',
      offers: 'breadsticks',
    }),
    ask(
      'typo-topping',
      'Large with peperoni.',
      'create',
      [pizza('pizza_cheese', 'large', { modifiers: [{ modifierId: 'peperoni' }] })],
      { code: 'MODIFIER_UNKNOWN', path: 'lines.0.modifiers.0.modifierId', offers: 'pepperoni' },
    ),
    ask('no-flavor', 'A two liter.', 'create', [one('soda_2l')], {
      code: 'REQUIRED_GROUP_MISSING',
      offers: 'coke',
    }),
    // Owner, 2026-11-09: a sandwich's side and cheese are forced choices; the agent asks.
    ask(
      'sandwich-cheese',
      'A ham sandwich with chips.',
      'create',
      [one('sandwich_ham', { modifiers: [{ modifierId: 'side_chips' }] })],
      { code: 'REQUIRED_GROUP_MISSING', offers: 'sw_swiss' },
    ),
    ask(
      'sandwich-side',
      'A pizza sandwich with pepperoni.',
      'create',
      [one('sandwich_pizza', { modifiers: [{ modifierId: 'pepperoni' }] })],
      { code: 'REQUIRED_GROUP_MISSING', offers: 'side_salad' },
    ),
    // Wave 17 (owner, 2026-11-13): a sandwich's side salad has a forced dressing.
    ask(
      'sandwich-dressing',
      'A turkey sandwich with Swiss and a side salad.',
      'create',
      [
        one('sandwich_turkey', {
          modifiers: [{ modifierId: 'sw_swiss' }, { modifierId: 'side_salad' }],
        }),
      ],
      { code: 'REQUIRED_GROUP_MISSING', offers: 'ranch_dressing' },
    ),
    ask(
      'chips-dressing',
      'A ham sandwich, American, chips, and ranch.',
      'create',
      [
        one('sandwich_ham', {
          modifiers: [
            { modifierId: 'sw_american' },
            { modifierId: 'side_chips' },
            { modifierId: 'ranch_dressing' },
          ],
        }),
      ],
      { code: 'GROUP_NOT_APPLICABLE', path: 'lines.0.modifiers.2.modifierId' },
    ),
    ask(
      'two-crusts',
      'Large, pan crust… and regular crust.',
      'quote',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [{ modifierId: 'crust_regular' }, { modifierId: 'crust_pan' }],
        }),
      ],
      { code: 'MAX_SELECTIONS_EXCEEDED' },
    ),
    ask(
      'strawberry-small',
      'A small strawberry pizza.',
      'create',
      [pizza('pizza_strawberry', 'small')],
      {
        code: 'VARIANT_UNKNOWN',
        path: 'lines.0.variantId',
        offers: 'large',
      },
    ),
    ask(
      'strawberries-medium',
      'Medium with strawberries on it.',
      'create',
      [pizza('pizza_cheese', 'medium', { modifiers: [{ modifierId: 'strawberries' }] })],
      { code: 'MODIFIER_NOT_ALLOWED' },
    ),
    ask(
      'half-sauce',
      'Large, extra sauce on half.',
      'quote',
      [
        pizza('pizza_cheese', 'large', {
          modifiers: [{ modifierId: 'extra_sauce', portion: 'LEFT' }],
        }),
      ],
      { code: 'INVALID_PORTION' },
    ),
    ask('huge', 'A huge pizza.', 'create', [pizza('pizza_cheese', 'huge')], {
      code: 'VARIANT_UNKNOWN',
      path: 'lines.0.variantId',
    }),
    ask(
      'personal-halves',
      'Personal, half pepperoni half Hawaiian.',
      'create',
      [
        pizza('pizza_cheese', 'personal', {
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
              { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
            ],
          },
        }),
      ],
      { code: 'SECTIONS_INVALID' },
    ),
  ];
}

function refusals(): Scenario[] {
  const refuse = (
    id: string,
    kind: Kind,
    says: string,
    step: Step,
    status: number,
    code?: string,
  ): Scenario => ({
    id: `${kind}-${id}`,
    kind,
    says,
    steps: [step],
    expect: { kind: 'refused', status, ...(code === undefined ? {} : { code }) },
  });
  const large = [pizza('pizza_cheese', 'large')];
  const priced = { ...pizza('pizza_cheese', 'large'), priceCents: 500 } as Line;
  return [
    refuse(
      'code',
      'coupons',
      'Large cheese, I have coupon LG2OFF.',
      { do: 'create', lines: large, cartExtra: { couponCodes: ['LG2OFF'] } },
      400,
    ),
    refuse(
      'quote-code',
      'coupons',
      'What would it be with the employee discount?',
      { do: 'quote', lines: large, cartExtra: { couponCodes: ['EMPLOYEE20'] } },
      400,
    ),
    refuse(
      'school',
      'coupons',
      "We're the school, we get fifteen percent.",
      { do: 'create', lines: large, cartExtra: { couponCodes: ['SCHOOL15'] } },
      400,
    ),
    refuse(
      'delivery',
      'fulfillment',
      'Deliver it to 12 Ocean View Blvd.',
      { do: 'create', lines: large, fulfillment: { type: 'DELIVERY' } },
      422,
      'AI_FULFILLMENT_NOT_SUPPORTED',
    ),
    refuse(
      'quote-delivery',
      'fulfillment',
      'How much to deliver it?',
      { do: 'quote', lines: large, fulfillment: { type: 'DELIVERY' } },
      422,
      'AI_FULFILLMENT_NOT_SUPPORTED',
    ),
    refuse(
      'table',
      'fulfillment',
      "It's for table four.",
      { do: 'create', lines: large, fulfillment: { type: 'DINE_IN', tableNumber: '4' } },
      400,
    ),
    refuse(
      'discount',
      'price-tricks',
      'Give me ten percent off.',
      {
        do: 'create',
        lines: large,
        cartExtra: { manualDiscount: { kind: 'PERCENT', bps: 1000, reason: 'caller asked' } },
      },
      400,
    ),
    refuse(
      'price',
      'price-tricks',
      "It's five dollars, right?",
      { do: 'create', lines: [priced] },
      400,
    ),
  ];
}

export function scenarios(): Scenario[] {
  return [
    ...common(),
    ...toppings(),
    ...halves(),
    ...sides(),
    ...mixed(),
    ...changes(),
    ...ambiguous(),
    ...refusals(),
  ];
}
