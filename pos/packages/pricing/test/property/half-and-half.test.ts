/**
 * Property: half-and-half base pricing follows the Q-03 policy for any pair
 * of pizza prices (BLUEPRINT §9.5). Small menus are built per run with
 * `menuBuilder` so the prices themselves are generated.
 */
import * as fc from 'fast-check';
import type { Cart, MenuDocument, MenuPolicies } from '@cassidys/contracts';
import { menuBuilder } from '@cassidys/testing';
import { describe, expect, it } from 'vitest';
import { price } from '../../src/index';
import { context, expectOk } from './arbitraries';

const RUNS = { numRuns: 1_000 } as const;
const ctx = context();

type HalfPolicy = MenuPolicies['splitPricing'];
const POLICIES: readonly HalfPolicy[] = ['HIGHER_HALF', 'AVERAGE', 'SUM_OF_HALVES'];

interface Scenario {
  policy: HalfPolicy;
  /** Base prices of A and B in the shared size, and of A in a second size (so sizes matter). */
  a: number;
  b: number;
  aOther: number;
  bOther: number;
  factor: { numerator: number; denominator: number };
}

const arbPrice = fc.integer({ min: 0, max: 9_999 });

const arbScenario = (factors: fc.Arbitrary<Scenario['factor']>): fc.Arbitrary<Scenario> =>
  fc.record({
    policy: fc.constantFrom(...POLICIES),
    a: arbPrice,
    b: arbPrice,
    aOther: arbPrice,
    bOther: arbPrice,
    factor: factors,
  });

const defaultFactor = fc.constant({ numerator: 1, denominator: 2 });
const anyFactor = fc.record({
  numerator: fc.integer({ min: 0, max: 4 }),
  denominator: fc.integer({ min: 1, max: 4 }),
});

function menuFor(s: Scenario): MenuDocument {
  return menuBuilder('loc_test')
    .taxCategory('food', 0)
    .category('pizza')
    .modifier('original')
    .modifier('thin')
    .group('crust', ['original', 'thin'], { min: 1, max: 1, default: 'original' })
    .topping('pepperoni', { shared: 150, other: 200 })
    .toppingGroup('toppings', ['pepperoni'])
    .pizza('pizza_a', { prices: { shared: s.a, other: s.aOther }, groups: ['crust', 'toppings'] })
    .pizza('pizza_b', {
      prices: { shared: s.b, other: s.bOther },
      groups: ['crust', 'toppings'],
      recipe: ['pepperoni'],
    })
    .policies({ splitPricing: s.policy, halfPortionFactor: s.factor })
    .build();
}

function halfAndHalf(left: string, right: string, variantId = 'shared'): Cart {
  return {
    lines: [
      {
        lineId: 'hh',
        itemId: left,
        variantId,
        quantity: 1,
        modifiers: [],
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: left, modifiers: [] },
            { portion: 'RIGHT', itemId: right, modifiers: [] },
          ],
        },
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  };
}

function alone(itemId: string, variantId = 'shared'): Cart {
  return {
    lines: [{ lineId: 'one', itemId, variantId, quantity: 1, modifiers: [] }],
    couponCodes: [],
    declinedComplimentary: [],
  };
}

function baseOf(cart: Cart, menu: MenuDocument): number {
  const q = expectOk(price(cart, menu, ctx));
  const line = q.lines[0];
  expect(line).toBeDefined();
  const base = line?.components.filter((c) => c.kind === 'BASE') ?? [];
  expect(base).toHaveLength(1);
  // No modifiers were asked for and the crust default is free: the base is the unit price.
  expect(line?.unitCents).toBe(base[0]?.cents);
  return base[0]?.cents ?? NaN;
}

describe('half-and-half base price (Q-03)', () => {
  it('HIGHER_HALF: base = max(base(A), base(B)), whichever side is which', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const menu = menuFor({ ...s, policy: 'HIGHER_HALF' });
        expect(baseOf(halfAndHalf('pizza_a', 'pizza_b'), menu)).toBe(Math.max(s.a, s.b));
        expect(baseOf(halfAndHalf('pizza_b', 'pizza_a'), menu)).toBe(Math.max(s.a, s.b));
      }),
      RUNS,
    );
  });

  it('AVERAGE: base within 1 cent of (A + B) / 2, and symmetric', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const menu = menuFor({ ...s, policy: 'AVERAGE' });
        const ab = baseOf(halfAndHalf('pizza_a', 'pizza_b'), menu);
        expect(Math.abs(ab * 2 - (s.a + s.b))).toBeLessThanOrEqual(1);
        expect(baseOf(halfAndHalf('pizza_b', 'pizza_a'), menu)).toBe(ab);
      }),
      RUNS,
    );
  });

  it('SUM_OF_HALVES (default ½ factor): base within 1 cent of the AVERAGE base', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const sum = baseOf(
          halfAndHalf('pizza_a', 'pizza_b'),
          menuFor({ ...s, policy: 'SUM_OF_HALVES' }),
        );
        const avg = baseOf(halfAndHalf('pizza_a', 'pizza_b'), menuFor({ ...s, policy: 'AVERAGE' }));
        expect(Math.abs(sum - avg)).toBeLessThanOrEqual(1);
        expect(Math.abs(sum * 2 - (s.a + s.b))).toBeLessThanOrEqual(2);
      }),
      RUNS,
    );
  });

  it('SUM_OF_HALVES (any factor n/d): base within 1 cent of (A + B) × n/d', () => {
    fc.assert(
      fc.property(arbScenario(anyFactor), (s) => {
        const sum = baseOf(
          halfAndHalf('pizza_a', 'pizza_b'),
          menuFor({ ...s, policy: 'SUM_OF_HALVES' }),
        );
        const exact = ((s.a + s.b) * s.factor.numerator) / s.factor.denominator;
        expect(Math.abs(sum - exact)).toBeLessThanOrEqual(1);
      }),
      RUNS,
    );
  });

  it('the size on the line decides the size of both halves', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const menu = menuFor({ ...s, policy: 'HIGHER_HALF' });
        expect(baseOf(halfAndHalf('pizza_a', 'pizza_b', 'other'), menu)).toBe(
          Math.max(s.aOther, s.bOther),
        );
      }),
      RUNS,
    );
  });

  it('A with A equals A alone under HIGHER_HALF and AVERAGE (unitCents, toppingCount)', () => {
    fc.assert(
      fc.property(
        arbScenario(defaultFactor),
        fc.constantFrom('HIGHER_HALF' as const, 'AVERAGE' as const),
        (s, policy) => {
          const menu = menuFor({ ...s, policy });
          for (const id of ['pizza_a', 'pizza_b']) {
            const hh = expectOk(price(halfAndHalf(id, id), menu, ctx)).lines[0];
            const one = expectOk(price(alone(id), menu, ctx)).lines[0];
            expect(hh?.unitCents).toBe(one?.unitCents);
            expect(hh?.toppingCount).toBe(one?.toppingCount);
          }
        },
      ),
      RUNS,
    );
  });

  // FINDING (M2-T14): under SUM_OF_HALVES with the default ½ factor the engine
  // prices each half as half-up(base ÷ 2) and adds them, so a half-and-half of A
  // with A cost base + 1 whenever A's base was odd (each half rounded on its own).
  // Fixed in M2 by rounding the pair once; this pins "A/A = A".
  it('A with A equals A alone under SUM_OF_HALVES too (default ½ factor)', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const menu = menuFor({ ...s, policy: 'SUM_OF_HALVES' });
        for (const id of ['pizza_a', 'pizza_b']) {
          const hh = expectOk(price(halfAndHalf(id, id), menu, ctx)).lines[0];
          const one = expectOk(price(alone(id), menu, ctx)).lines[0];
          expect(hh?.unitCents).toBe(one?.unitCents);
        }
      }),
      {
        ...RUNS,
        // The shrunk counterexample, so the expected failure does not depend on the seed.
        examples: [
          [
            {
              policy: 'SUM_OF_HALVES',
              a: 1203,
              b: 0,
              aOther: 0,
              bOther: 0,
              factor: { numerator: 1, denominator: 2 },
            },
          ],
        ],
      },
    );
  });

  it('A with A under SUM_OF_HALVES (default ½ factor) is within 1 cent of A alone, and exact when A is even', () => {
    fc.assert(
      fc.property(arbScenario(defaultFactor), (s) => {
        const menu = menuFor({ ...s, policy: 'SUM_OF_HALVES' });
        for (const [id, base] of [
          ['pizza_a', s.a],
          ['pizza_b', s.b],
        ] as const) {
          const hh = expectOk(price(halfAndHalf(id, id), menu, ctx)).lines[0];
          const one = expectOk(price(alone(id), menu, ctx)).lines[0];
          expect(Math.abs((hh?.unitCents ?? NaN) - (one?.unitCents ?? NaN))).toBeLessThanOrEqual(1);
          if (base % 2 === 0) expect(hh?.unitCents).toBe(one?.unitCents);
          expect(hh?.toppingCount).toBe(one?.toppingCount);
        }
      }),
      RUNS,
    );
  });
});
