import { describe, expect, it } from 'vitest';
import {
  abs,
  add,
  assertCents,
  cents,
  centsFromBigInt,
  compare,
  isCents,
  magnitude,
  max,
  min,
  MoneyError,
  multiplyByQuantity,
  negate,
  show,
  subtract,
  sum,
  toBigInt,
  ZERO,
  type Cents,
} from '../../src/money';
import { expectMoneyError, MAX, MIN, raw, rawList } from './helpers';

describe('MoneyError', () => {
  it('carries code, message and optional details', () => {
    const withDetails = new MoneyError('OVERFLOW', 'boom', { a: 1 });
    expect(withDetails).toBeInstanceOf(Error);
    expect(withDetails.code).toBe('OVERFLOW');
    expect(withDetails.message).toBe('boom');
    expect(withDetails.details).toEqual({ a: 1 });
    expect(withDetails.name).toBe('MoneyError');

    const withoutDetails = new MoneyError('INVALID_RATE', 'nope');
    expect(withoutDetails.details).toBeUndefined();
    expect('details' in withoutDetails).toBe(false);
  });
});

describe('show', () => {
  it('stringifies any value for messages', () => {
    expect(show(5)).toBe('5');
    expect(show(10n)).toBe('10');
    expect(show(undefined)).toBe('undefined');
  });
});

describe('cents', () => {
  it('accepts safe integers including bounds and negatives', () => {
    expect(cents(0)).toBe(0);
    expect(cents(1)).toBe(1);
    expect(cents(-1)).toBe(-1);
    expect(cents(MAX)).toBe(MAX);
    expect(cents(MIN)).toBe(MIN);
  });

  it('normalises -0 to 0', () => {
    expect(Object.is(cents(-0), 0)).toBe(true);
  });

  it.each([
    ['fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['beyond MAX', MAX + 1],
    ['beyond MIN', MIN - 1],
    ['tiny fraction', 0.1 + 0.2],
  ])('rejects %s with NOT_INTEGER_CENTS', (_label, value) => {
    const error = expectMoneyError(() => cents(value), 'NOT_INTEGER_CENTS');
    expect(error.details).toEqual({ value });
  });
});

describe('isCents', () => {
  it.each([0, 1, -1, MAX, MIN])('is true for safe integer %d', (value) => {
    expect(isCents(value)).toBe(true);
  });

  it.each([
    ['fraction', 0.5],
    ['NaN', Number.NaN],
    ['too large', MAX + 1],
    ['string', '5'],
    ['bigint', 5n],
    ['null', null],
    ['undefined', undefined],
    ['object', { __brand: 'Cents' }],
  ])('is false for %s', (_label, value) => {
    expect(isCents(value)).toBe(false);
  });
});

describe('assertCents', () => {
  it('passes valid cents through', () => {
    expect(() => {
      assertCents(5);
    }).not.toThrow();
  });

  it('names the offending argument in details', () => {
    const error = expectMoneyError(() => {
      assertCents(1.25, 'total');
    }, 'NOT_INTEGER_CENTS');
    expect(error.details).toEqual({ total: 1.25 });
    expect(error.message).toContain('total');
  });

  it('defaults the label to "amount"', () => {
    const error = expectMoneyError(() => {
      assertCents('x');
    }, 'NOT_INTEGER_CENTS');
    expect(error.details).toEqual({ amount: 'x' });
  });
});

describe('ZERO', () => {
  it('is zero', () => {
    expect(ZERO).toBe(0);
  });
});

describe('centsFromBigInt / toBigInt', () => {
  it('round-trips at the bounds', () => {
    expect(centsFromBigInt(BigInt(MAX))).toBe(MAX);
    expect(centsFromBigInt(BigInt(MIN))).toBe(MIN);
    expect(centsFromBigInt(0n)).toBe(0);
    expect(toBigInt(cents(MAX))).toBe(BigInt(MAX));
    expect(toBigInt(cents(-7))).toBe(-7n);
  });

  it('throws OVERFLOW one past each bound', () => {
    const high = expectMoneyError(() => centsFromBigInt(BigInt(MAX) + 1n, 'test'), 'OVERFLOW');
    expect(high.details).toEqual({ operation: 'test', value: '9007199254740992' });
    expectMoneyError(() => centsFromBigInt(BigInt(MIN) - 1n), 'OVERFLOW');
  });

  it('toBigInt validates its input', () => {
    expectMoneyError(() => toBigInt(raw(0.5)), 'NOT_INTEGER_CENTS');
  });
});

describe('add', () => {
  it('adds exactly', () => {
    expect(add(cents(1), cents(2))).toBe(3);
    expect(add(cents(-5), cents(5))).toBe(0);
    expect(add(cents(1599), cents(-200))).toBe(1399);
    expect(add(ZERO, ZERO)).toBe(0);
  });

  it('reaches the bounds exactly', () => {
    expect(add(cents(MAX - 1), cents(1))).toBe(MAX);
    expect(add(cents(MIN + 1), cents(-1))).toBe(MIN);
  });

  it('throws OVERFLOW past the bounds', () => {
    const error = expectMoneyError(() => add(cents(MAX), cents(1)), 'OVERFLOW');
    expect(error.details).toEqual({ operation: 'add', a: MAX, b: 1 });
    expectMoneyError(() => add(cents(MIN), cents(-1)), 'OVERFLOW');
    expectMoneyError(() => add(cents(MAX), cents(MAX)), 'OVERFLOW');
  });

  it('validates both operands', () => {
    expectMoneyError(() => add(raw(0.5), cents(1)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => add(cents(1), raw(Number.NaN)), 'NOT_INTEGER_CENTS');
  });
});

describe('subtract', () => {
  it('subtracts exactly', () => {
    expect(subtract(cents(5), cents(3))).toBe(2);
    expect(subtract(cents(3), cents(5))).toBe(-2);
    expect(subtract(cents(5), cents(5))).toBe(0);
  });

  it('throws OVERFLOW past the bounds', () => {
    expectMoneyError(() => subtract(cents(MIN), cents(1)), 'OVERFLOW');
    expectMoneyError(() => subtract(cents(MAX), cents(-1)), 'OVERFLOW');
  });

  it('validates both operands', () => {
    expectMoneyError(() => subtract(raw(1.1), cents(1)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => subtract(cents(1), raw(1.1)), 'NOT_INTEGER_CENTS');
  });
});

describe('sum', () => {
  it('sums a list and treats the empty list as ZERO', () => {
    expect(sum([])).toBe(0);
    expect(sum(rawList([1]))).toBe(1);
    expect(sum(rawList([1599, 250, -100]))).toBe(1749);
  });

  it('throws OVERFLOW when the running total overflows', () => {
    expectMoneyError(() => sum(rawList([MAX, 1])), 'OVERFLOW');
  });

  it('validates every element', () => {
    expectMoneyError(() => sum(rawList([1, 2.5])), 'NOT_INTEGER_CENTS');
  });
});

describe('negate', () => {
  it('flips the sign and keeps zero unsigned', () => {
    expect(negate(cents(5))).toBe(-5);
    expect(negate(cents(-5))).toBe(5);
    expect(Object.is(negate(ZERO), 0)).toBe(true);
    expect(negate(cents(MAX))).toBe(MIN);
    expect(negate(cents(MIN))).toBe(MAX);
  });

  it('validates its input', () => {
    expectMoneyError(() => negate(raw(0.5)), 'NOT_INTEGER_CENTS');
  });
});

describe('multiplyByQuantity', () => {
  it('multiplies by non-negative integer quantities', () => {
    expect(multiplyByQuantity(cents(1599), 3)).toBe(4797);
    expect(multiplyByQuantity(cents(1599), 1)).toBe(1599);
    expect(multiplyByQuantity(cents(1599), 0)).toBe(0);
    expect(multiplyByQuantity(cents(-250), 4)).toBe(-1000);
    expect(multiplyByQuantity(ZERO, 1000)).toBe(0);
  });

  it('never returns -0', () => {
    expect(Object.is(multiplyByQuantity(cents(-5), 0), 0)).toBe(true);
  });

  it('reaches MAX exactly and overflows one past it', () => {
    expect(multiplyByQuantity(cents(MAX), 1)).toBe(MAX);
    expect(multiplyByQuantity(cents(3), 3002399751580330)).toBe(9007199254740990);
    const error = expectMoneyError(() => multiplyByQuantity(cents(MAX), 2), 'OVERFLOW');
    expect(error.details).toEqual({ operation: 'multiplyByQuantity', a: MAX, quantity: 2 });
    expectMoneyError(() => multiplyByQuantity(cents(3), 3002399751580331), 'OVERFLOW');
    expectMoneyError(() => multiplyByQuantity(cents(MIN), 2), 'OVERFLOW');
  });

  it.each([
    ['negative', -1],
    ['fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['unsafe', MAX + 1],
  ])('rejects %s quantity with INVALID_QUANTITY', (_label, qty) => {
    const error = expectMoneyError(() => multiplyByQuantity(cents(100), qty), 'INVALID_QUANTITY');
    expect(error.details).toEqual({ quantity: qty });
  });

  it('validates the amount before the quantity', () => {
    expectMoneyError(() => multiplyByQuantity(raw(0.5), -1), 'NOT_INTEGER_CENTS');
  });
});

describe('compare / min / max', () => {
  it('compare returns -1, 0, 1', () => {
    expect(compare(cents(1), cents(2))).toBe(-1);
    expect(compare(cents(2), cents(1))).toBe(1);
    expect(compare(cents(2), cents(2))).toBe(0);
    expect(compare(cents(MIN), cents(MAX))).toBe(-1);
    expect(compare(cents(-1), cents(-2))).toBe(1);
  });

  it('min and max pick the right operand, including ties', () => {
    expect(min(cents(1), cents(2))).toBe(1);
    expect(min(cents(2), cents(1))).toBe(1);
    expect(min(cents(-3), cents(3))).toBe(-3);
    expect(min(cents(7), cents(7))).toBe(7);
    expect(max(cents(1), cents(2))).toBe(2);
    expect(max(cents(2), cents(1))).toBe(2);
    expect(max(cents(-3), cents(3))).toBe(3);
    expect(max(cents(7), cents(7))).toBe(7);
  });

  it('validate operands', () => {
    expectMoneyError(() => compare(raw(0.5), cents(1)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => compare(cents(1), raw(0.5)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => min(raw(0.5), cents(1)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => max(cents(1), raw(0.5)), 'NOT_INTEGER_CENTS');
  });
});

describe('abs / magnitude', () => {
  it('returns the magnitude', () => {
    expect(abs(cents(-5))).toBe(5);
    expect(abs(cents(5))).toBe(5);
    expect(abs(ZERO)).toBe(0);
    expect(abs(cents(MIN))).toBe(MAX);
    expect(magnitude(cents(-12))).toBe(12);
    expect(magnitude(cents(12))).toBe(12);
  });

  it('validates its input', () => {
    expectMoneyError(() => abs(raw(0.5)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => magnitude(raw(Number.NaN)), 'NOT_INTEGER_CENTS');
  });
});

describe('every function rejects unvalidated input', () => {
  const bad = raw(1.5);
  const good = cents(1);
  const cases: readonly [string, () => unknown][] = [
    ['add', () => add(bad, good)],
    ['subtract', () => subtract(bad, good)],
    ['sum', () => sum([good, bad])],
    ['negate', () => negate(bad)],
    ['multiplyByQuantity', () => multiplyByQuantity(bad, 1)],
    ['compare', () => compare(bad, good)],
    ['min', () => min(bad, good)],
    ['max', () => max(bad, good)],
    ['abs', () => abs(bad)],
    ['toBigInt', () => toBigInt(bad)],
  ];

  it.each(cases)('%s', (_name, fn) => {
    expectMoneyError(fn, 'NOT_INTEGER_CENTS');
  });
});

describe('type-level brand', () => {
  it('a Cents value is a number at runtime', () => {
    const value: Cents = cents(42);
    expect(typeof value).toBe('number');
  });
});
