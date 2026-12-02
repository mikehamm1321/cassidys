import { describe, expect, it } from 'vitest';
import { allocate, allocateByAmounts, allocateByWeights, cents } from '../../src/money';
import { expectMoneyError, MAX, MIN, raw, rawList } from './helpers';

describe('allocate', () => {
  it.each<[number, number, number[]]>([
    [100, 3, [33, 33, 34]],
    [101, 3, [33, 34, 34]],
    [102, 3, [34, 34, 34]],
    [100, 1, [100]],
    [0, 4, [0, 0, 0, 0]],
    [1, 1, [1]],
    [1, 3, [0, 0, 1]],
    [2, 5, [0, 0, 0, 1, 1]],
    [3, 5, [0, 0, 1, 1, 1]],
    [7, 2, [3, 4]],
    [1000, 4, [250, 250, 250, 250]],
    [-100, 3, [-33, -33, -34]],
    [-101, 3, [-33, -34, -34]],
    [-1, 3, [0, 0, -1]],
    [-7, 2, [-3, -4]],
  ])('allocate(%d, %d) → %j', (total, shares, expected) => {
    const parts = allocate(cents(total), shares);
    expect(parts).toEqual(expected);
    expect(parts.reduce((acc, p) => acc + p, 0)).toBe(total);
  });

  it('handles the safe-integer bounds', () => {
    expect(allocate(cents(MAX), 1)).toEqual([MAX]);
    expect(allocate(cents(MIN), 1)).toEqual([MIN]);
    // MAX = 9007199254740991 = 3 * 3002399751580330 + 1
    expect(allocate(cents(MAX), 3)).toEqual([3002399751580330, 3002399751580330, 3002399751580331]);
    expect(allocate(cents(MIN), 3)).toEqual([
      -3002399751580330, -3002399751580330, -3002399751580331,
    ]);
  });

  it('never returns -0 parts', () => {
    for (const part of allocate(cents(-1), 3)) {
      expect(Object.is(part, -0)).toBe(false);
    }
  });

  it.each([
    ['zero', 0],
    ['negative', -2],
    ['fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', MAX + 1],
  ])('rejects %s shares with INVALID_SPLIT', (_label, shares) => {
    const error = expectMoneyError(() => allocate(cents(100), shares), 'INVALID_SPLIT');
    expect(error.details).toEqual({ shares });
  });

  it('validates the total', () => {
    expectMoneyError(() => allocate(raw(10.5), 2), 'NOT_INTEGER_CENTS');
  });
});

describe('allocateByWeights', () => {
  it.each<[number, number[], number[]]>([
    [100, [1, 1, 1], [34, 33, 33]], // equal remainders: tie goes to the earlier index
    [100, [1, 2, 3], [17, 33, 50]],
    [100, [3, 2, 1], [50, 33, 17]],
    [7, [3, 3, 3], [3, 2, 2]],
    [10, [0, 1], [0, 10]],
    [10, [1, 0], [10, 0]],
    [10, [0, 1, 0], [0, 10, 0]],
    [1, [1, 1], [1, 0]],
    [1, [1, 2], [0, 1]], // 1/3 vs 2/3: larger remainder wins
    [0, [5, 5], [0, 0]],
    [100, [50, 50], [50, 50]],
    [100, [1], [100]],
    [5, [1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 0]],
    [-100, [1, 2, 3], [-17, -33, -50]],
    [-100, [1, 1, 1], [-34, -33, -33]],
    [-1, [1, 2], [0, -1]],
    [1234, [1599, 899, 250], [718, 404, 112]],
  ])('allocateByWeights(%d, %j) → %j', (total, weights, expected) => {
    const parts = allocateByWeights(cents(total), weights);
    expect(parts).toEqual(expected);
    expect(parts.reduce((acc, p) => acc + p, 0)).toBe(total);
  });

  it('does not mutate the weights array', () => {
    const weights = [3, 1, 2];
    allocateByWeights(cents(10), weights);
    expect(weights).toEqual([3, 1, 2]);
  });

  it('handles huge weights and amounts without precision loss', () => {
    expect(allocateByWeights(cents(MAX), [MAX, MAX])).toEqual([4503599627370496, 4503599627370495]);
    expect(allocateByWeights(cents(MAX), [1, MAX - 1])).toEqual([1, MAX - 1]);
    expect(allocateByWeights(cents(MIN), [1, 1, 1])).toEqual([
      -3002399751580331, -3002399751580330, -3002399751580330,
    ]);
  });

  it.each([
    ['empty', []],
    ['negative weight', [1, -1]],
    ['fractional weight', [1, 0.5]],
    ['NaN weight', [Number.NaN]],
    ['Infinity weight', [1, Number.POSITIVE_INFINITY]],
    ['unsafe weight', [MAX + 1]],
    ['all zero', [0, 0, 0]],
    ['single zero', [0]],
  ])('rejects %s with INVALID_SPLIT', (_label, weights) => {
    expectMoneyError(() => allocateByWeights(cents(100), weights), 'INVALID_SPLIT');
  });

  it('validates the total', () => {
    expectMoneyError(() => allocateByWeights(raw(0.5), [1]), 'NOT_INTEGER_CENTS');
  });
});

describe('allocateByAmounts', () => {
  it('spreads a discount in proportion to line amounts', () => {
    expect(allocateByAmounts(cents(500), rawList([1000, 2000, 3000]))).toEqual([83, 167, 250]);
    expect(allocateByAmounts(cents(-500), rawList([1000, 2000, 3000]))).toEqual([-83, -167, -250]);
    expect(allocateByAmounts(cents(100), rawList([1599, 0, 1599]))).toEqual([50, 0, 50]);
    expect(allocateByAmounts(cents(1), rawList([1599, 1599]))).toEqual([1, 0]);
  });

  it('rejects empty, all-zero and negative line amounts with INVALID_SPLIT', () => {
    expectMoneyError(() => allocateByAmounts(cents(100), []), 'INVALID_SPLIT');
    expectMoneyError(() => allocateByAmounts(cents(100), rawList([0, 0])), 'INVALID_SPLIT');
    expectMoneyError(() => allocateByAmounts(cents(100), rawList([100, -5])), 'INVALID_SPLIT');
  });

  it('rejects non-integer line amounts with NOT_INTEGER_CENTS, naming the index', () => {
    const error = expectMoneyError(
      () => allocateByAmounts(cents(100), rawList([100, 2.5])),
      'NOT_INTEGER_CENTS',
    );
    expect(error.details).toEqual({ 'amounts[1]': 2.5 });
  });

  it('validates the total', () => {
    expectMoneyError(() => allocateByAmounts(raw(0.5), rawList([1])), 'NOT_INTEGER_CENTS');
  });
});
