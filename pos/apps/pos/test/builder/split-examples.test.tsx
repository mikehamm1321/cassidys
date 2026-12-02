import { describe, expect, it } from 'vitest';
import { CartLineSchema, type CartLine } from '@cassidys/contracts';
import { renderBuilder, mod, type Harness } from './harness';

/**
 * The owner's eleven worked examples (docs/discovery/CASSIDYS_MENU_AND_PRICING.md
 * §3.6, ADR-0011, fixtures CAS-SPLIT-001…011) built tap by tap. The builder
 * must hand back exactly the line the fixture prices; the price itself is the
 * engine's business.
 */

interface Example {
  name: string;
  start: string;
  build: (ui: Harness) => void;
  expected: CartLine;
}

const large = (
  sections: CartLine['sections'],
  modifiers: CartLine['modifiers'] = [],
): CartLine => ({
  itemId: 'pizza_cheese',
  variantId: 'large',
  quantity: 1,
  modifiers,
  ...(sections === undefined ? {} : { sections }),
});

const part = (
  portion: 'LEFT' | 'RIGHT' | 'T1' | 'T2' | 'T3' | 'Q1' | 'Q2' | 'Q3' | 'Q4',
  itemId: string,
  modifiers: CartLine['modifiers'] = [],
) => ({ portion, itemId, modifiers });

const EXAMPLES: Example[] = [
  {
    name: '1 half Combination / half pepperoni',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Halves');
      ui.section('Left half');
      ui.pizza('Combination');
      ui.section('Right half');
      ui.tap('Pepperoni');
    },
    expected: large({
      style: 'HALVES',
      parts: [part('LEFT', 'pizza_combination'), part('RIGHT', 'pizza_cheese', [mod('pepperoni')])],
    }),
  },
  {
    name: '2 half cheese / half pepperoni',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Halves');
      ui.section('Right half');
      ui.tap('Pepperoni');
    },
    expected: large({
      style: 'HALVES',
      parts: [part('LEFT', 'pizza_cheese'), part('RIGHT', 'pizza_cheese', [mod('pepperoni')])],
    }),
  },
  {
    name: '3 half pepperoni + mushroom / half cheese',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Halves');
      ui.tap('Pepperoni');
      ui.tap('Mushroom');
    },
    expected: large({
      style: 'HALVES',
      parts: [
        part('LEFT', 'pizza_cheese', [mod('pepperoni'), mod('mushroom')]),
        part('RIGHT', 'pizza_cheese'),
      ],
    }),
  },
  {
    name: '4 half pepperoni / half mushroom',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Halves');
      ui.tap('Pepperoni');
      ui.section('Right half');
      ui.tap('Mushroom');
    },
    expected: large({
      style: 'HALVES',
      parts: [
        part('LEFT', 'pizza_cheese', [mod('pepperoni')]),
        part('RIGHT', 'pizza_cheese', [mod('mushroom')]),
      ],
    }),
  },
  {
    name: '5 half Hawaiian / half pepperoni',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Halves');
      ui.pizza('Hawaiian');
      ui.section('Right half');
      ui.tap('Pepperoni');
    },
    expected: large({
      style: 'HALVES',
      parts: [part('LEFT', 'pizza_hawaiian'), part('RIGHT', 'pizza_cheese', [mod('pepperoni')])],
    }),
  },
  {
    name: '6 half Combination / half Hawaiian (started from the Combination tile)',
    start: 'pizza_combination',
    build: (ui) => {
      ui.split('Halves');
      ui.section('Right half');
      ui.pizza('Hawaiian');
    },
    expected: large({
      style: 'HALVES',
      parts: [part('LEFT', 'pizza_combination'), part('RIGHT', 'pizza_hawaiian')],
    }),
  },
  {
    name: '7 half Combination with extra mushroom on that half / half cheese',
    start: 'pizza_combination',
    build: (ui) => {
      ui.split('Halves');
      ui.more('Mushroom', 'Extra');
      ui.section('Right half');
      ui.pizza('Cheese Pizza');
    },
    expected: large({
      style: 'HALVES',
      parts: [
        part('LEFT', 'pizza_combination', [mod('mushroom', 'EXTRA')]),
        part('RIGHT', 'pizza_cheese'),
      ],
    }),
  },
  {
    name: '8 thirds: pepperoni / mushroom / olives',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Thirds');
      ui.tap('Pepperoni');
      ui.section('Third 2');
      ui.tap('Mushroom');
      ui.section('Third 3');
      ui.tap('Black Olives');
    },
    expected: large({
      style: 'THIRDS',
      parts: [
        part('T1', 'pizza_cheese', [mod('pepperoni')]),
        part('T2', 'pizza_cheese', [mod('mushroom')]),
        part('T3', 'pizza_cheese', [mod('black_olives')]),
      ],
    }),
  },
  {
    name: '9 thirds: Combination / Hawaiian / pepperoni',
    start: 'pizza_combination',
    build: (ui) => {
      ui.split('Thirds');
      ui.section('Third 2');
      ui.pizza('Hawaiian');
      ui.section('Third 3');
      ui.pizza('Cheese Pizza');
      ui.tap('Pepperoni');
    },
    expected: large({
      style: 'THIRDS',
      parts: [
        part('T1', 'pizza_combination'),
        part('T2', 'pizza_hawaiian'),
        part('T3', 'pizza_cheese', [mod('pepperoni')]),
      ],
    }),
  },
  {
    name: '10 quarter Hawaiian, the rest cheese',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Quarters');
      ui.pizza('Hawaiian');
    },
    expected: large({
      style: 'QUARTERS',
      parts: [
        part('Q1', 'pizza_hawaiian'),
        part('Q2', 'pizza_cheese'),
        part('Q3', 'pizza_cheese'),
        part('Q4', 'pizza_cheese'),
      ],
    }),
  },
  {
    name: '11 extra cheese on the whole pizza + pepperoni on one quarter',
    start: 'pizza_cheese',
    build: (ui) => {
      ui.split('Quarters');
      ui.option('Cheese', 'Extra cheese');
      ui.tap('Pepperoni');
    },
    expected: large(
      {
        style: 'QUARTERS',
        parts: [
          part('Q1', 'pizza_cheese', [mod('pepperoni')]),
          part('Q2', 'pizza_cheese'),
          part('Q3', 'pizza_cheese'),
          part('Q4', 'pizza_cheese'),
        ],
      },
      [mod('extra_cheese')],
    ),
  },
];

describe('PizzaBuilder: the owner split examples (ADR-0011)', () => {
  it.each(EXAMPLES)('$name', async ({ start, build, expected }) => {
    const ui = renderBuilder(start);
    build(ui);
    const line = await ui.finish();
    expect(line).toEqual(expected);
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });
});
