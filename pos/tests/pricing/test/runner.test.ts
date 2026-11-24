import { describe, expect, it } from 'vitest';
import { FixtureSchema, REQUIRED_TAGS, type FixtureInput } from '../src/fixture-schema';
import { diffExpectation, runFixture } from '../src/runner';

/**
 * The runner's own checks on free items. A fixture that lists `complimentary` lists every
 * free item the order earns: one the engine gives that the fixture does not name is a
 * mismatch, so `"complimentary": []` means "earns none" (a delivery with only a pizza,
 * owner 2026-11-23) instead of checking nothing.
 */
function fixture(
  fulfillmentType: 'PICKUP' | 'DELIVERY',
  complimentary: { ruleId: string; quantity: number; declined?: boolean }[] | undefined,
): FixtureInput {
  // Extra Large cheese 2669. Pickup: tax 9.75% = 260.2275 → 260, total 2929.
  // Delivery: + 700 fee, taxed; 9.75% of 3369 = 328.4775 → 328, total 3697.
  const delivery = fulfillmentType === 'DELIVERY';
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
    cart: { lines: [{ lineId: 'p', itemId: 'pizza_cheese', variantId: 'xlarge' }] },
    expected: {
      ok: true,
      subtotalCents: 2669,
      totalCents: delivery ? 3697 : 2929,
      ...(complimentary === undefined ? {} : { complimentary }),
    },
  };
}
const problems = (input: FixtureInput): string[] => {
  const parsed = FixtureSchema.parse(input);
  return diffExpectation(parsed, runFixture(parsed));
};

describe('the runner on free items', () => {
  it('an empty list means the order earns none: a free item the engine gives is a mismatch', () => {
    expect(problems(fixture('PICKUP', []))).toEqual([
      'complimentary ranch not expected (quantity 1)',
    ]);
    expect(problems(fixture('DELIVERY', []))).toEqual([]);
  });

  it('a listed rule the engine does not give is still a mismatch, and a wrong count too', () => {
    expect(problems(fixture('DELIVERY', [{ ruleId: 'ranch', quantity: 1 }]))).toEqual([
      'complimentary ranch missing',
    ]);
    expect(problems(fixture('PICKUP', [{ ruleId: 'ranch', quantity: 2 }]))).toEqual([
      'complimentary ranch quantity 1 ≠ 2',
    ]);
    expect(
      problems(fixture('PICKUP', [{ ruleId: 'ranch', quantity: 1, declined: false }])),
    ).toEqual([]);
  });

  it('a fixture that says nothing about free items is not checked on them', () => {
    expect(problems(fixture('PICKUP', undefined))).toEqual([]);
    expect(problems(fixture('DELIVERY', undefined))).toEqual([]);
  });

  it('the order-type limit is a rule every fixture set must cover', () => {
    expect(REQUIRED_TAGS).toContain('complimentary:order-type');
  });
});
