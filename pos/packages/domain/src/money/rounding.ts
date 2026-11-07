/**
 * Rounded division for money: percentages (tax, percent discounts) and
 * portion factors (half toppings).
 *
 * Why integer arithmetic only: a floating-point `1234 * 0.0825` is
 * 101.80499999999999 and `0.1 + 0.2` is not 0.3. Rounding such values to the
 * cent would depend on representation error rather than on the number, and a
 * tax total that is off by a cent breaks end-of-day reconciliation
 * (BLUEPRINT §4 principle 3, §9.8). So rates are integers (basis points,
 * 825 = 8.25 %), the product `amount × rate` is formed exactly in BigInt
 * (it can exceed 2^53), and the division is done with explicit quotient and
 * remainder so each rounding mode is a plain integer comparison.
 *
 * Project default is HALF_UP = round half away from zero (BLUEPRINT §9.3,
 * §9.8, pizza-pos-domain skill). Negative amounts (refunds, credits) round
 * symmetrically, so `round(-x) === -round(x)` in every mode. DOWN means
 * toward zero and UP means away from zero.
 */

import { assertCents, centsFromBigInt, MoneyError, show, type Cents } from './cents';

export type RoundingMode = 'HALF_UP' | 'HALF_EVEN' | 'DOWN' | 'UP';

export const DEFAULT_ROUNDING_MODE: RoundingMode = 'HALF_UP';

/** 100 % expressed in basis points. */
export const BASIS_POINTS_PER_UNIT = 10_000;

const BASIS_POINTS_PER_UNIT_BIG = BigInt(BASIS_POINTS_PER_UNIT);

/**
 * `numerator / denominator` rounded to an integer per `mode`. Denominator must
 * be positive; the numerator may have either sign.
 */
export function divideRounded(
  numerator: bigint,
  denominator: bigint,
  mode: RoundingMode = DEFAULT_ROUNDING_MODE,
): bigint {
  if (denominator <= 0n) {
    throw new MoneyError('INVALID_RATE', `Denominator must be positive, got ${show(denominator)}`, {
      denominator: show(denominator),
    });
  }
  const quotient = numerator / denominator; // BigInt division truncates toward zero
  const remainder = numerator % denominator; // carries the sign of the numerator
  if (remainder === 0n) {
    return quotient;
  }
  const awayFromZero = numerator < 0n ? quotient - 1n : quotient + 1n;
  const twiceRemainder = (remainder < 0n ? -remainder : remainder) * 2n;
  switch (mode) {
    case 'DOWN':
      return quotient;
    case 'UP':
      return awayFromZero;
    case 'HALF_UP':
      return twiceRemainder >= denominator ? awayFromZero : quotient;
    case 'HALF_EVEN':
      if (twiceRemainder > denominator) return awayFromZero;
      if (twiceRemainder < denominator) return quotient;
      return quotient % 2n === 0n ? quotient : awayFromZero;
    default:
      throw new MoneyError('INVALID_RATE', `Unknown rounding mode ${show(mode)}`, { mode });
  }
}

function assertRate(value: number, label: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new MoneyError(
      'INVALID_RATE',
      `${label} must be an integer >= ${min}, got ${show(value)}`,
      { [label]: value },
    );
  }
}

/**
 * `amount × rate`, where the rate is in basis points (825 = 8.25 %). The rate
 * may exceed 10 000 (e.g. 15 000 = 150 %). Throws `INVALID_RATE` for a
 * negative or non-integer rate.
 */
export function percentOf(
  amount: Cents,
  rateBasisPoints: number,
  mode: RoundingMode = DEFAULT_ROUNDING_MODE,
): Cents {
  assertCents(amount);
  assertRate(rateBasisPoints, 'rateBasisPoints', 0);
  const scaled = BigInt(amount) * BigInt(rateBasisPoints);
  return centsFromBigInt(divideRounded(scaled, BASIS_POINTS_PER_UNIT_BIG, mode), 'percentOf');
}

/**
 * `amount × numerator / denominator` for portion factors such as a half
 * topping (1, 2) or a double (2, 1). Numerator must be a non-negative integer
 * and denominator a positive integer; otherwise `INVALID_RATE`.
 */
export function applyFactor(
  amount: Cents,
  numerator: number,
  denominator: number,
  mode: RoundingMode = DEFAULT_ROUNDING_MODE,
): Cents {
  assertCents(amount);
  assertRate(numerator, 'numerator', 0);
  assertRate(denominator, 'denominator', 1);
  const scaled = BigInt(amount) * BigInt(numerator);
  return centsFromBigInt(divideRounded(scaled, BigInt(denominator), mode), 'applyFactor');
}
