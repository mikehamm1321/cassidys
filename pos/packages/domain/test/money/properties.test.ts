/**
 * Property tests (fast-check). Each property runs at least 1,000 times.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  abs,
  add,
  allocate,
  allocateByAmounts,
  allocateByWeights,
  applyFactor,
  cents,
  centsToDecimalString,
  compare,
  formatCents,
  multiplyByQuantity,
  negate,
  parseDecimalToCents,
  percentOf,
  subtract,
  sum,
  type RoundingMode,
} from '../../src/money';
import { MAX, MIN } from './helpers';

const RUNS = { numRuns: 1_000 } as const;
const MODES: readonly RoundingMode[] = ['HALF_UP', 'HALF_EVEN', 'DOWN', 'UP'];

/** Any valid cents value. */
const anyCents = fc.integer({ min: MIN, max: MAX }).map(cents);
/** Cents small enough that two of them (or 2× one) still fit in the safe range. */
const HALF_MAX = 4_503_599_627_370_495; // floor(MAX / 2)
const halfRangeCents = fc.integer({ min: -HALF_MAX, max: HALF_MAX }).map(cents);
const rounding = fc.constantFrom(...MODES);

const toBig = (n: number): bigint => BigInt(n);
const bigAbs = (n: bigint): bigint => (n < 0n ? -n : n);
const sumNumbers = (parts: readonly number[]): number =>
  Number(parts.reduce((acc, p) => acc + toBig(p), 0n));

describe('cents arithmetic properties', () => {
  it('subtract(add(a, b), b) === a', () => {
    fc.assert(
      fc.property(halfRangeCents, halfRangeCents, (a, b) => {
        expect(subtract(add(a, b), b)).toBe(a);
        expect(add(subtract(a, b), b)).toBe(a);
      }),
      RUNS,
    );
  });

  it('add is commutative and ZERO is the identity', () => {
    fc.assert(
      fc.property(halfRangeCents, halfRangeCents, (a, b) => {
        expect(add(a, b)).toBe(add(b, a));
        expect(add(a, cents(0))).toBe(a);
      }),
      RUNS,
    );
  });

  it('negate is an involution and add(a, negate(a)) === 0', () => {
    fc.assert(
      fc.property(anyCents, (a) => {
        expect(negate(negate(a))).toBe(a);
        expect(add(a, negate(a))).toBe(0);
        expect(abs(a)).toBe(a < 0 ? negate(a) : a);
      }),
      RUNS,
    );
  });

  it('multiplyByQuantity agrees with repeated addition', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }).map(cents),
        fc.nat(50),
        (a, qty) => {
          const expected = sum(Array.from({ length: qty }, () => a));
          expect(multiplyByQuantity(a, qty)).toBe(expected);
        },
      ),
      RUNS,
    );
  });

  it('compare is antisymmetric and consistent with <', () => {
    fc.assert(
      fc.property(anyCents, anyCents, (a, b) => {
        expect(compare(a, b) + compare(b, a)).toBe(0); // antisymmetric (0 + 0 avoids -0)
        expect(compare(a, b)).toBe(a < b ? -1 : a > b ? 1 : 0);
      }),
      RUNS,
    );
  });
});

describe('allocate properties', () => {
  it('sums to the total, parts differ by at most 1, leftover goes to the tail', () => {
    fc.assert(
      fc.property(anyCents, fc.integer({ min: 1, max: 200 }), (total, shares) => {
        const parts = allocate(total, shares);
        expect(parts).toHaveLength(shares);
        expect(sumNumbers(parts)).toBe(total);
        const lo = Math.min(...parts);
        const hi = Math.max(...parts);
        expect(hi - lo).toBeLessThanOrEqual(1);
        // Larger-magnitude parts come last: non-decreasing for positives, non-increasing for negatives.
        for (let i = 1; i < parts.length; i += 1) {
          const prev = parts[i - 1] ?? 0;
          const curr = parts[i] ?? 0;
          if (total >= 0) expect(curr).toBeGreaterThanOrEqual(prev);
          else expect(curr).toBeLessThanOrEqual(prev);
        }
      }),
      RUNS,
    );
  });

  it('is symmetric under negation', () => {
    fc.assert(
      fc.property(anyCents, fc.integer({ min: 1, max: 50 }), (total, shares) => {
        expect(allocate(negate(total), shares)).toEqual(allocate(total, shares).map(negate));
      }),
      RUNS,
    );
  });
});

describe('allocateByWeights properties', () => {
  const weightsArb = fc
    .array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 1, maxLength: 20 })
    .filter((ws) => ws.some((w) => w > 0));

  it('sums to the total and each part is within 1 cent of its exact share', () => {
    fc.assert(
      fc.property(anyCents, weightsArb, (total, weights) => {
        const parts = allocateByWeights(total, weights);
        expect(parts).toHaveLength(weights.length);
        expect(sumNumbers(parts)).toBe(total);
        const totalWeight = weights.reduce((acc, w) => acc + toBig(w), 0n);
        weights.forEach((w, i) => {
          const part = toBig(parts[i] ?? 0);
          if (w === 0) {
            expect(part).toBe(0n);
          }
          // |part × W − total × w| < W  ⇔  part is floor or ceil of the exact share.
          expect(bigAbs(part * totalWeight - toBig(total) * toBig(w)) < totalWeight).toBe(true);
        });
      }),
      RUNS,
    );
  });

  it('equal weights behave like allocate: parts differ by at most 1 and sum to the total', () => {
    fc.assert(
      fc.property(
        anyCents,
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 1_000 }),
        (total, count, weight) => {
          const parts = allocateByWeights(
            total,
            Array.from({ length: count }, () => weight),
          );
          expect(sumNumbers(parts)).toBe(total);
          expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
          // Same multiset as the even split, just ordered front-first instead of tail-first.
          const sorted = [...parts].sort((a, b) => a - b);
          const even = [...allocate(total, count)].sort((a, b) => a - b);
          expect(sorted).toEqual(even);
        },
      ),
      RUNS,
    );
  });

  it('is symmetric under negation and invariant to scaling the weights', () => {
    fc.assert(
      fc.property(anyCents, weightsArb, fc.integer({ min: 1, max: 1_000 }), (total, weights, k) => {
        const parts = allocateByWeights(total, weights);
        expect(allocateByWeights(negate(total), weights)).toEqual(parts.map(negate));
        expect(
          allocateByWeights(
            total,
            weights.map((w) => w * k),
          ),
        ).toEqual(parts);
      }),
      RUNS,
    );
  });

  it('allocateByAmounts sums to the total', () => {
    fc.assert(
      fc.property(
        anyCents,
        fc
          .array(fc.integer({ min: 0, max: 100_000 }).map(cents), { minLength: 1, maxLength: 15 })
          .filter((as) => as.some((a) => a > 0)),
        (total, amounts) => {
          const parts = allocateByAmounts(total, amounts);
          expect(sumNumbers(parts)).toBe(total);
          expect(parts).toEqual(allocateByWeights(total, amounts));
        },
      ),
      RUNS,
    );
  });
});

describe('rounding properties', () => {
  it('percentOf(x, 10000) === x in every mode', () => {
    fc.assert(
      fc.property(anyCents, rounding, (x, mode) => {
        expect(percentOf(x, 10_000, mode)).toBe(x);
      }),
      RUNS,
    );
  });

  it('percentOf is monotonic in the amount for a fixed rate', () => {
    fc.assert(
      fc.property(
        halfRangeCents,
        halfRangeCents,
        fc.integer({ min: 0, max: 20_000 }),
        rounding,
        (a, b, bps, mode) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          expect(percentOf(lo, bps, mode)).toBeLessThanOrEqual(percentOf(hi, bps, mode));
        },
      ),
      RUNS,
    );
  });

  it('percentOf is within 1 cent of the exact value and symmetric under negation', () => {
    fc.assert(
      fc.property(anyCents, fc.integer({ min: 0, max: 10_000 }), rounding, (x, bps, mode) => {
        const result = percentOf(x, bps, mode);
        expect(percentOf(negate(x), bps, mode)).toBe(negate(result));
        const scaledError = bigAbs(toBig(result) * 10_000n - toBig(x) * toBig(bps));
        expect(scaledError < 10_000n).toBe(true);
        // DOWN never exceeds the exact magnitude; UP never falls short.
        const resultScaled = bigAbs(toBig(result)) * 10_000n;
        const exactScaled = bigAbs(toBig(x)) * toBig(bps);
        if (mode === 'DOWN') expect(resultScaled <= exactScaled).toBe(true);
        if (mode === 'UP') expect(resultScaled >= exactScaled).toBe(true);
      }),
      RUNS,
    );
  });

  it('HALF_UP and HALF_EVEN agree except on exact halves, where HALF_UP rounds away from zero', () => {
    fc.assert(
      fc.property(anyCents, fc.integer({ min: 0, max: 10_000 }), (x, bps) => {
        const halfUp = percentOf(x, bps, 'HALF_UP');
        const halfEven = percentOf(x, bps, 'HALF_EVEN');
        const twiceRemainder = bigAbs((toBig(x) * toBig(bps)) % 10_000n) * 2n;
        if (twiceRemainder === 10_000n) {
          expect(Math.abs(halfUp)).toBeGreaterThanOrEqual(Math.abs(halfEven));
          expect(Math.abs(halfUp - halfEven)).toBeLessThanOrEqual(1);
        } else {
          expect(halfUp).toBe(halfEven);
        }
      }),
      RUNS,
    );
  });

  it('applyFactor(x, n, n) === x and applyFactor(x, 1, 1) === x', () => {
    fc.assert(
      fc.property(anyCents, fc.integer({ min: 1, max: 1_000 }), rounding, (x, n, mode) => {
        expect(applyFactor(x, n, n, mode)).toBe(x);
        expect(applyFactor(x, 1, 1, mode)).toBe(x);
      }),
      RUNS,
    );
  });

  it('two halves add back to the whole within 1 cent, and exactly for even amounts', () => {
    fc.assert(
      fc.property(halfRangeCents, (x) => {
        const half = applyFactor(x, 1, 2);
        expect(Math.abs(add(half, half) - x)).toBeLessThanOrEqual(1);
        if (x % 2 === 0) expect(add(half, half)).toBe(x);
      }),
      RUNS,
    );
  });
});

describe('format / parse properties', () => {
  it('parseDecimalToCents(centsToDecimalString(x)) === x for all safe cents', () => {
    fc.assert(
      fc.property(anyCents, (x) => {
        expect(parseDecimalToCents(centsToDecimalString(x))).toBe(x);
      }),
      RUNS,
    );
  });

  it('parseDecimalToCents(formatCents(x)) === x for all safe cents', () => {
    fc.assert(
      fc.property(anyCents, (x) => {
        expect(parseDecimalToCents(formatCents(x))).toBe(x);
        expect(parseDecimalToCents(formatCents(x, { showSign: true }))).toBe(x);
      }),
      RUNS,
    );
  });

  it('centsToDecimalString always has exactly two decimals and a sign iff negative', () => {
    fc.assert(
      fc.property(anyCents, (x) => {
        const text = centsToDecimalString(x);
        expect(text).toMatch(/^-?\d+\.\d{2}$/);
        expect(text.startsWith('-')).toBe(x < 0);
      }),
      RUNS,
    );
  });

  it('formatCents groups thousands and never emits a signed zero', () => {
    fc.assert(
      fc.property(anyCents, (x) => {
        const text = formatCents(x);
        expect(text).toMatch(/^-?\$\d{1,3}(,\d{3})*\.\d{2}$/);
        if (x === 0) expect(text).toBe('$0.00');
      }),
      RUNS,
    );
  });
});
