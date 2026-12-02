import { describe, expect, it } from 'vitest';
import { cents, centsToDecimalString, formatCents, parseDecimalToCents } from '../../src/money';
import { expectMoneyError, MAX, MIN, raw } from './helpers';

describe('formatCents', () => {
  it.each<[number, string]>([
    [0, '$0.00'],
    [1, '$0.01'],
    [5, '$0.05'],
    [99, '$0.99'],
    [100, '$1.00'],
    [1234, '$12.34'],
    [99999, '$999.99'],
    [100000, '$1,000.00'],
    [123456, '$1,234.56'],
    [123456789, '$1,234,567.89'],
    [100000000, '$1,000,000.00'],
    [-1, '-$0.01'],
    [-5, '-$0.05'],
    [-1234, '-$12.34'],
    [-123456, '-$1,234.56'],
    [MAX, '$90,071,992,547,409.91'],
    [MIN, '-$90,071,992,547,409.91'],
  ])('formatCents(%d) → %s', (amount, expected) => {
    expect(formatCents(cents(amount))).toBe(expected);
  });

  it('supports a custom (or empty) currency symbol', () => {
    expect(formatCents(cents(1234), { currencySymbol: '' })).toBe('12.34');
    expect(formatCents(cents(-1234), { currencySymbol: 'USD ' })).toBe('-USD 12.34');
    expect(formatCents(cents(1234), { currencySymbol: '€' })).toBe('€12.34');
  });

  it('showSign adds + to positives only', () => {
    expect(formatCents(cents(1234), { showSign: true })).toBe('+$12.34');
    expect(formatCents(cents(-1234), { showSign: true })).toBe('-$12.34');
    expect(formatCents(cents(0), { showSign: true })).toBe('$0.00');
    expect(formatCents(cents(1234), { showSign: false })).toBe('$12.34');
    expect(formatCents(cents(5), { showSign: true, currencySymbol: '' })).toBe('+0.05');
  });

  it('validates its input', () => {
    expectMoneyError(() => formatCents(raw(12.5)), 'NOT_INTEGER_CENTS');
    expectMoneyError(() => formatCents(raw(Number.NaN)), 'NOT_INTEGER_CENTS');
  });
});

describe('centsToDecimalString', () => {
  it.each<[number, string]>([
    [0, '0.00'],
    [1, '0.01'],
    [50, '0.50'],
    [1599, '15.99'],
    [1500, '15.00'],
    [123456, '1234.56'],
    [-1, '-0.01'],
    [-200, '-2.00'],
    [-123456, '-1234.56'],
    [MAX, '90071992547409.91'],
    [MIN, '-90071992547409.91'],
  ])('centsToDecimalString(%d) → %s', (amount, expected) => {
    expect(centsToDecimalString(cents(amount))).toBe(expected);
  });

  it('validates its input', () => {
    expectMoneyError(() => centsToDecimalString(raw(0.5)), 'NOT_INTEGER_CENTS');
  });
});

describe('parseDecimalToCents', () => {
  it.each<[string, number]>([
    ['15.99', 1599],
    ['15', 1500],
    ['0.5', 50],
    ['0.05', 5],
    ['.5', 50],
    ['.05', 5],
    ['0', 0],
    ['0.00', 0],
    ['-0.00', 0],
    ['-0', 0],
    [' $15.99 ', 1599],
    ['$15.99', 1599],
    ['$15', 1500],
    ['-2.00', -200],
    ['-2', -200],
    ['-$2.00', -200],
    ['-.5', -50],
    ['+3', 300],
    ['+$3.5', 350],
    ['1,234.56', 123456],
    ['1,234', 123400],
    ['$1,234,567.89', 123456789],
    ['12,345.6', 1234560],
    ['\t15.99\n', 1599],
    ['007', 700],
    ['90071992547409.91', MAX],
    ['-90071992547409.91', MIN],
    ['$90,071,992,547,409.91', MAX],
  ])('parseDecimalToCents(%j) → %d', (input, expected) => {
    expect(parseDecimalToCents(input)).toBe(expected);
  });

  it('never returns -0', () => {
    expect(Object.is(parseDecimalToCents('-0.00'), 0)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['symbol only', '$'],
    ['sign only', '-'],
    ['dot only', '.'],
    ['sign and symbol only', '-$'],
    ['three decimals', '15.999'],
    ['trailing dot', '15.'],
    ['letters', '15.99abc'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['exponent', '1e5'],
    ['exponent upper', '1E5'],
    ['hex', '0x10'],
    ['double sign', '--5'],
    ['sign after symbol', '$-2.00'],
    ['double symbol', '$$5'],
    ['two dots', '1.2.3'],
    ['inner space', '1 5'],
    ['comma in fraction', '1.2,3'],
    ['bad grouping', '1,23.45'],
    ['bad grouping 2', '12,3456'],
    ['leading comma', ',123'],
    ['trailing comma', '123,'],
    ['grouping with 4 digits', '1234,567'],
    ['unicode digits', '١٢'],
    ['parentheses negative', '(5.00)'],
    ['too large', '90071992547409.92'],
    ['too large negative', '-90071992547409.92'],
    ['way too large', '99999999999999999999'],
  ])('rejects %s with INVALID_DECIMAL', (_label, input) => {
    const error = expectMoneyError(() => parseDecimalToCents(input), 'INVALID_DECIMAL');
    expect(error.details).toMatchObject({ input });
  });

  it('rejects non-string input from untyped callers', () => {
    expectMoneyError(() => parseDecimalToCents(15.99 as unknown as string), 'INVALID_DECIMAL');
    expectMoneyError(() => parseDecimalToCents(null as unknown as string), 'INVALID_DECIMAL');
  });

  it('is exact where parseFloat is not', () => {
    // 0.1 + 0.2 style inputs: digit scaling, not binary doubles.
    expect(parseDecimalToCents('0.1')).toBe(10);
    expect(parseDecimalToCents('0.2')).toBe(20);
    expect(parseDecimalToCents('0.3')).toBe(30);
    expect(parseDecimalToCents('1.15')).toBe(115);
    expect(parseDecimalToCents('4.35')).toBe(435);
    expect(parseDecimalToCents('2.67')).toBe(267);
    expect(parseDecimalToCents('19.99')).toBe(1999);
  });
});

describe('round trips', () => {
  it.each([0, 1, -1, 99, 100, 1599, -200, 123456, MAX, MIN])(
    'parseDecimalToCents(centsToDecimalString(%d)) and formatCents are inverse',
    (amount) => {
      const value = cents(amount);
      expect(parseDecimalToCents(centsToDecimalString(value))).toBe(value);
      expect(parseDecimalToCents(formatCents(value))).toBe(value);
    },
  );
});
