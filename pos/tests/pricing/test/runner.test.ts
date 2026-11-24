import { describe, expect, it } from 'vitest';
import { FixtureSchema, REQUIRED_TAGS, type FixtureInput } from '../src/fixture-schema';
import { diffExpectation, runFixture } from '../src/runner';

/**
 * The runner's own checks on free items. A fixture that lists `complimentary` lists every
 * free item the order earns: one the engine gives that the fixture does not name is a
 * mismatch, so `"complimentary": []` means "earns none" (a delivery with only a pizza,
 * owner 2026-11-23) instead of checking nothing.
 *
 * Owner 2026-11-24: each listed free item also says which lines earned it (`sources`), the
 * whole list in the cart's line order; the runner compares it exactly.
 */
interface Free {
  ruleId: string;
  quantity: number;
  declined?: boolean;
  sources: { lineId: string; quantity: number }[];
}
const WINGS = { lineId: 'w', itemId: 'wings_10', variantId: 'regular' };

function fixture(
  fulfillmentType: 'PICKUP' | 'DELIVERY',
  complimentary: Free[] | undefined,
  options: { wings?: boolean; declined?: boolean } = {},
): FixtureInput {
  // Extra Large cheese 2669. Pickup: tax 9.75% = 260.2275 → 260, total 2929.
  // Delivery: + 700 fee, taxed; 9.75% of 3369 = 328.4775 → 328, total 3697.
  // With 10 wings (1699): 4368. Pickup: tax 425.88 → 426, total 4794.
  // Delivery: 4368 + 700 = 5068; tax 494.13 → 494, total 5562.
  const delivery = fulfillmentType === 'DELIVERY';
  const wings = options.wings === true;
  const total = wings ? (delivery ? 5562 : 4794) : delivery ? 3697 : 2929;
  return {
    id: 'RUN-FREE-001',
    description: 'runner self-test',
    status: 'placeholder',
    tags: ['complimentary:order'],
    notes: ['see the comment above'],
    menu: { kind: 'cassidys' },
    context: {
      at: '2026-11-23T18:00:00-08:00',
      channel: 'COUNTER',
      fulfillmentType,
      ...(delivery ? { deliveryZoneId: 'delivery_radius' } : {}),
    },
    cart: {
      lines: [
        { lineId: 'p', itemId: 'pizza_cheese', variantId: 'xlarge' },
        ...(wings ? [WINGS] : []),
      ],
      ...(options.declined === true ? { declinedComplimentary: ['ranch'] } : {}),
    },
    expected: {
      ok: true,
      subtotalCents: wings ? 4368 : 2669,
      totalCents: total,
      ...(complimentary === undefined ? {} : { complimentary }),
    },
  };
}
const problems = (input: FixtureInput): string[] => {
  const parsed = FixtureSchema.parse(input);
  return diffExpectation(parsed, runFixture(parsed));
};
const pizzaOne: Free = { ruleId: 'ranch', quantity: 1, sources: [{ lineId: 'p', quantity: 1 }] };

describe('the runner on free items', () => {
  it('an empty list means the order earns none: a free item the engine gives is a mismatch', () => {
    expect(problems(fixture('PICKUP', []))).toEqual([
      'complimentary ranch not expected (quantity 1)',
    ]);
    expect(problems(fixture('DELIVERY', []))).toEqual([]);
  });

  it('a listed rule the engine does not give is still a mismatch, and a wrong count too', () => {
    expect(problems(fixture('DELIVERY', [pizzaOne]))).toEqual(['complimentary ranch missing']);
    expect(
      problems(
        fixture('PICKUP', [
          { ruleId: 'ranch', quantity: 2, sources: [{ lineId: 'p', quantity: 2 }] },
        ]),
      ),
    ).toEqual([
      'complimentary ranch quantity 1 ≠ 2',
      'complimentary ranch sources [p × 1] ≠ [p × 2]',
    ]);
    expect(problems(fixture('PICKUP', [{ ...pizzaOne, declined: false }]))).toEqual([]);
  });

  it('a fixture that says nothing about free items is not checked on them', () => {
    expect(problems(fixture('PICKUP', undefined))).toEqual([]);
    expect(problems(fixture('DELIVERY', undefined))).toEqual([]);
  });

  it('the order-type limit is a rule every fixture set must cover', () => {
    expect(REQUIRED_TAGS).toContain('complimentary:order-type');
  });
});

describe('the runner on which line earned a free item (owner, 2026-11-24)', () => {
  // Pickup, an Extra Large cheese and 10 wings: 1 with the pizza (line p), 2 with the wings
  // (line w). On a delivery only the wings' 2.
  const right: Free = {
    ruleId: 'ranch',
    quantity: 3,
    sources: [
      { lineId: 'p', quantity: 1 },
      { lineId: 'w', quantity: 2 },
    ],
  };

  it('the right lines with the right counts pass', () => {
    expect(problems(fixture('PICKUP', [right], { wings: true }))).toEqual([]);
    expect(
      problems(
        fixture(
          'DELIVERY',
          [{ ruleId: 'ranch', quantity: 2, sources: [{ lineId: 'w', quantity: 2 }] }],
          { wings: true },
        ),
      ),
    ).toEqual([]);
  });

  it('the right total on the wrong line is a mismatch', () => {
    expect(
      problems(
        fixture(
          'DELIVERY',
          [{ ruleId: 'ranch', quantity: 2, sources: [{ lineId: 'p', quantity: 2 }] }],
          { wings: true },
        ),
      ),
    ).toEqual(['complimentary ranch sources [w × 2] ≠ [p × 2]']);
  });

  it('the right total split wrongly between the right lines is a mismatch', () => {
    const swapped: Free = {
      ...right,
      sources: [
        { lineId: 'p', quantity: 2 },
        { lineId: 'w', quantity: 1 },
      ],
    };
    expect(problems(fixture('PICKUP', [swapped], { wings: true }))).toEqual([
      'complimentary ranch sources [p × 1, w × 2] ≠ [p × 2, w × 1]',
    ]);
  });

  it('the list is whole and in the cart’s line order: a missing or misplaced line is a mismatch', () => {
    const backwards: Free = { ...right, sources: [...right.sources].reverse() };
    expect(problems(fixture('PICKUP', [backwards], { wings: true }))).toEqual([
      'complimentary ranch sources [p × 1, w × 2] ≠ [w × 2, p × 1]',
    ]);
    const lumped: Free = { ...right, sources: [{ lineId: 'w', quantity: 3 }] };
    expect(problems(fixture('PICKUP', [lumped], { wings: true }))).toEqual([
      'complimentary ranch sources [p × 1, w × 2] ≠ [w × 3]',
    ]);
  });

  it('a declined rule has none: `[]`', () => {
    const declined: Free = { ruleId: 'ranch', quantity: 0, declined: true, sources: [] };
    expect(problems(fixture('PICKUP', [declined], { wings: true, declined: true }))).toEqual([]);
  });

  it('a fixture that names a free item must say which lines earned it', () => {
    const missing = fixture('PICKUP', [pizzaOne]) as unknown as {
      expected: { complimentary: { sources?: unknown }[] };
    };
    delete missing.expected.complimentary[0]?.sources;
    const parsed = FixtureSchema.safeParse(missing);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path.join('.')).toBe('expected.complimentary.0.sources');
  });

  it('a fixture whose sources do not add up to its quantity is refused before it runs', () => {
    const parsed = FixtureSchema.safeParse(
      fixture('PICKUP', [{ ...right, quantity: 4 }], { wings: true }),
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message)).toEqual([
      'sources add up to 3, not the quantity 4',
    ]);
  });
});
