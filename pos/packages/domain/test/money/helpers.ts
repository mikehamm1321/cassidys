import { expect } from 'vitest';
import { MoneyError, type Cents, type MoneyErrorCode } from '../../src/money';

/** Brands a number as Cents without validation, for feeding bad input to the SUT. */
export const raw = (n: number): Cents => n as Cents;

/** Brands a list of numbers as Cents (test fixtures only). */
export const rawList = (ns: readonly number[]): Cents[] => ns.map(raw);

/** Asserts `fn` throws a MoneyError with `code` and returns it for further checks. */
export function expectMoneyError(fn: () => unknown, code: MoneyErrorCode): MoneyError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(MoneyError);
  const moneyError = caught as MoneyError;
  expect(moneyError.code).toBe(code);
  expect(moneyError.name).toBe('MoneyError');
  return moneyError;
}

export const MAX = Number.MAX_SAFE_INTEGER;
export const MIN = Number.MIN_SAFE_INTEGER;
