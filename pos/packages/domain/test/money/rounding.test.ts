import { describe, expect, it } from 'vitest';
import {
  applyFactor,
  BASIS_POINTS_PER_UNIT,
  cents,
  DEFAULT_ROUNDING_MODE,
  divideRounded,
  percentOf,
  type RoundingMode,
} from '../../src/money';
import { expectMoneyError, MAX, MIN, raw } from './helpers';

const MODES: readonly RoundingMode[] = ['HALF_UP', 'HALF_EVEN', 'DOWN', 'UP'];

describe('defaults', () => {
  it('project default is HALF_UP and 100 % is 10 000 bps', () => {
    expect(DEFAULT_ROUNDING_MODE).toBe('HALF_UP');
    expect(BASIS_POINTS_PER_UNIT).toBe(10_000);
  });
});

describe('divideRounded', () => {
  it('returns the exact quotient when there is no remainder', () => {
    for (const mode of MODES) {
      expect(divideRounded(10n, 5n, mode)).toBe(2n);
      expect(divideRounded(-10n, 5n, mode)).toBe(-2n);
      expect(divideRounded(0n, 7n, mode)).toBe(0n);
    }
  });

  it('defaults to HALF_UP', () => {
    expect(divideRounded(5n, 2n)).toBe(3n);
    expect(divideRounded(-5n, 2n)).toBe(-3n);
  });

  // [numerator, denominator, HALF_UP, HALF_EVEN, DOWN, UP]
  it.each<[bigint, bigint, bigint, bigint, bigint, bigint]>([
    [1n, 2n, 1n, 0n, 0n, 1n], // 0.5
    [3n, 2n, 2n, 2n, 1n, 2n], // 1.5
    [5n, 2n, 3n, 2n, 2n, 3n], // 2.5
    [7n, 2n, 4n, 4n, 3n, 4n], // 3.5
    [1n, 3n, 0n, 0n, 0n, 1n], // 0.333
    [2n, 3n, 1n, 1n, 0n, 1n], // 0.666
    [-1n, 2n, -1n, 0n, 0n, -1n],
    [-3n, 2n, -2n, -2n, -1n, -2n],
    [-5n, 2n, -3n, -2n, -2n, -3n],
    [-7n, 2n, -4n, -4n, -3n, -4n],
    [-1n, 3n, 0n, 0n, 0n, -1n],
    [-2n, 3n, -1n, -1n, 0n, -1n],
  ])('%d / %d → HALF_UP %d, HALF_EVEN %d, DOWN %d, UP %d', (n, d, halfUp, halfEven, down, up) => {
    expect(divideRounded(n, d, 'HALF_UP')).toBe(halfUp);
    expect(divideRounded(n, d, 'HALF_EVEN')).toBe(halfEven);
    expect(divideRounded(n, d, 'DOWN')).toBe(down);
    expect(divideRounded(n, d, 'UP')).toBe(up);
  });

  it('rejects a zero or negative denominator', () => {
    expectMoneyError(() => divideRounded(1n, 0n), 'INVALID_RATE');
    expectMoneyError(() => divideRounded(1n, -2n), 'INVALID_RATE');
  });

  it('rejects an unknown mode from an untyped caller', () => {
    const error = expectMoneyError(
      () => divideRounded(1n, 2n, 'FLOOR' as unknown as RoundingMode),
      'INVALID_RATE',
    );
    expect(error.details).toEqual({ mode: 'FLOOR' });
  });
});

describe('percentOf', () => {
  // [amount, bps, HALF_UP, HALF_EVEN, DOWN, UP]
  const table: readonly [number, number, number, number, number, number][] = [
    [1234, 825, 102, 102, 101, 102], // 101.805
    [-1234, 825, -102, -102, -101, -102],
    [1, 750, 0, 0, 0, 1], // 0.075
    [-1, 750, 0, 0, 0, -1],
    [3, 5000, 2, 2, 1, 2], // 1.5
    [-3, 5000, -2, -2, -1, -2],
    [5, 5000, 3, 2, 2, 3], // 2.5
    [-5, 5000, -3, -2, -2, -3],
    [1, 5000, 1, 0, 0, 1], // 0.5
    [-1, 5000, -1, 0, 0, -1],
    [1234, 1000, 123, 123, 123, 124], // 123.4
    [1999, 825, 165, 165, 164, 165], // 164.9175
    [100, 825, 8, 8, 8, 9], // 8.25
    [100, 850, 9, 8, 8, 9], // 8.5
    [300, 850, 26, 26, 25, 26], // 25.5
    [0, 825, 0, 0, 0, 0],
    [1599, 0, 0, 0, 0, 0],
    [1599, 10_000, 1599, 1599, 1599, 1599],
    [-1599, 10_000, -1599, -1599, -1599, -1599],
    [1599, 15_000, 2399, 2398, 2398, 2399], // 2398.5
    [1599, 20_000, 3198, 3198, 3198, 3198],
  ];

  it.each(table)(
    'percentOf(%d, %d bps) → HALF_UP %d, HALF_EVEN %d, DOWN %d, UP %d',
    (amount, bps, halfUp, halfEven, down, up) => {
      expect(percentOf(cents(amount), bps, 'HALF_UP')).toBe(halfUp);
      expect(percentOf(cents(amount), bps, 'HALF_EVEN')).toBe(halfEven);
      expect(percentOf(cents(amount), bps, 'DOWN')).toBe(down);
      expect(percentOf(cents(amount), bps, 'UP')).toBe(up);
    },
  );

  it('defaults to HALF_UP (half away from zero)', () => {
    expect(percentOf(cents(5), 5000)).toBe(3);
    expect(percentOf(cents(-5), 5000)).toBe(-3);
    expect(percentOf(cents(1234), 825)).toBe(102);
  });

  it('is exact on values that would misround in floating point', () => {
    // 1234 * 0.0825 = 101.80499999999999 in doubles; exact value is 101.805.
    expect(percentOf(cents(1234), 825)).toBe(102);
    // 0.145 * 100 = 14.499999999999998 in doubles; exact value is 14.5.
    expect(percentOf(cents(100), 1450)).toBe(15);
    expect(percentOf(cents(100), 1450, 'HALF_EVEN')).toBe(14);
  });

  it('handles MAX_SAFE_INTEGER amounts without losing precision', () => {
    expect(percentOf(cents(MAX), 10_000)).toBe(MAX);
    expect(percentOf(cents(MIN), 10_000)).toBe(MIN);
    // 9007199254740991 * 825 / 10000 = 743093938516131.7575 → 743093938516132
    expect(percentOf(cents(MAX), 825)).toBe(743093938516132);
    expect(percentOf(cents(MAX), 825, 'DOWN')).toBe(743093938516131);
  });

  it('throws OVERFLOW when the result leaves the safe range', () => {
    expectMoneyError(() => percentOf(cents(MAX), 10_001), 'OVERFLOW');
    expectMoneyError(() => percentOf(cents(MIN), 20_000), 'OVERFLOW');
  });

  it.each([
    ['negative', -1],
    ['fraction', 8.25],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', MAX + 1],
  ])('rejects %s rate with INVALID_RATE', (_label, bps) => {
    const error = expectMoneyError(() => percentOf(cents(100), bps), 'INVALID_RATE');
    expect(error.details).toEqual({ rateBasisPoints: bps });
  });

  it('validates the amount', () => {
    expectMoneyError(() => percentOf(raw(12.5), 825), 'NOT_INTEGER_CENTS');
  });
});

describe('applyFactor', () => {
  it('halves with HALF_UP by default (half toppings)', () => {
    expect(applyFactor(cents(100), 1, 2)).toBe(50);
    expect(applyFactor(cents(3), 1, 2)).toBe(2);
    expect(applyFactor(cents(5), 1, 2)).toBe(3);
    expect(applyFactor(cents(199), 1, 2)).toBe(100);
    expect(applyFactor(cents(-199), 1, 2)).toBe(-100);
    expect(applyFactor(cents(1), 1, 2)).toBe(1);
  });

  it('honours every rounding mode', () => {
    expect(applyFactor(cents(5), 1, 2, 'HALF_EVEN')).toBe(2);
    expect(applyFactor(cents(7), 1, 2, 'HALF_EVEN')).toBe(4);
    expect(applyFactor(cents(7), 1, 4, 'HALF_UP')).toBe(2); // 1.75
    expect(applyFactor(cents(7), 1, 4, 'DOWN')).toBe(1);
    expect(applyFactor(cents(5), 1, 4, 'UP')).toBe(2); // 1.25
    expect(applyFactor(cents(-7), 1, 4, 'DOWN')).toBe(-1);
    expect(applyFactor(cents(-5), 1, 4, 'UP')).toBe(-2);
  });

  it('scales up as well (double, 1.5×)', () => {
    expect(applyFactor(cents(150), 2, 1)).toBe(300);
    expect(applyFactor(cents(100), 3, 2)).toBe(150);
    expect(applyFactor(cents(1), 3, 2)).toBe(2);
    expect(applyFactor(cents(0), 3, 2)).toBe(0);
    expect(applyFactor(cents(99), 0, 1)).toBe(0);
  });

  it('is identity for n/n and exact at the bounds', () => {
    expect(applyFactor(cents(MAX), 7, 7)).toBe(MAX);
    expect(applyFactor(cents(MIN), 1, 1)).toBe(MIN);
  });

  it('throws OVERFLOW when the result leaves the safe range', () => {
    expectMoneyError(() => applyFactor(cents(MAX), 2, 1), 'OVERFLOW');
  });

  it.each([
    ['negative numerator', -1, 2],
    ['fractional numerator', 0.5, 1],
    ['NaN numerator', Number.NaN, 1],
    ['zero denominator', 1, 0],
    ['negative denominator', 1, -2],
    ['fractional denominator', 1, 2.5],
    ['Infinity denominator', 1, Number.POSITIVE_INFINITY],
  ])('rejects %s with INVALID_RATE', (_label, numerator, denominator) => {
    expectMoneyError(() => applyFactor(cents(100), numerator, denominator), 'INVALID_RATE');
  });

  it('validates the amount', () => {
    expectMoneyError(() => applyFactor(raw(0.5), 1, 2), 'NOT_INTEGER_CENTS');
  });
});
