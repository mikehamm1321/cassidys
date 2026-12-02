/**
 * Splitting an amount into parts that sum back exactly (split checks, order
 * discounts spread over lines, refunds spread over payments).
 *
 * All division is BigInt so no floating point is involved. Negative totals
 * (refund splits) are allocated on the magnitude and then negated, so the
 * result is the mirror image of the positive case.
 */

import {
  assertCents,
  centsFromBigInt,
  magnitude as magnitudeNumber,
  MoneyError,
  show,
  type Cents,
} from './cents';

function magnitudeOf(total: Cents): { negative: boolean; magnitude: bigint } {
  return { negative: total < 0, magnitude: BigInt(magnitudeNumber(total)) };
}

/**
 * Even split into `shares` parts. Each part is `floor(|total| / shares)`;
 * the leftover cents go one each to the last parts, filling backwards from
 * the final element (BLUEPRINT: "assign leftover cents to the last share").
 * The parts always sum to `total` exactly.
 *
 *   allocate(100, 3) → [33, 33, 34]
 *   allocate(-100, 3) → [-33, -33, -34]
 */
export function allocate(total: Cents, shares: number): Cents[] {
  assertCents(total, 'total');
  if (!Number.isSafeInteger(shares) || shares < 1) {
    throw new MoneyError(
      'INVALID_SPLIT',
      `Shares must be a positive integer, got ${show(shares)}`,
      {
        shares,
      },
    );
  }
  const { negative, magnitude } = magnitudeOf(total);
  const divisor = BigInt(shares);
  const base = magnitude / divisor;
  const leftover = Number(magnitude % divisor); // 0 <= leftover < shares, so safe
  const firstBumped = shares - leftover;
  const parts: Cents[] = [];
  for (let i = 0; i < shares; i += 1) {
    const part = i >= firstBumped ? base + 1n : base;
    parts.push(centsFromBigInt(negative ? -part : part, 'allocate'));
  }
  return parts;
}

interface WeightedPart {
  readonly index: number;
  floor: bigint;
  readonly remainder: bigint;
}

/**
 * Proportional split by integer weights using the largest-remainder method:
 * each part starts at `floor(|total| × w / W)`, then the leftover cents go
 * one each to the parts with the largest remainders; ties go to the earlier
 * index. A zero weight always receives zero. Parts sum to `total` exactly.
 *
 * Throws `INVALID_SPLIT` when `weights` is empty, contains a negative or
 * non-integer weight, or all weights are zero.
 */
export function allocateByWeights(total: Cents, weights: readonly number[]): Cents[] {
  assertCents(total, 'total');
  if (weights.length === 0) {
    throw new MoneyError('INVALID_SPLIT', 'Weights must not be empty');
  }
  let totalWeight = 0n;
  for (const weight of weights) {
    if (!Number.isSafeInteger(weight) || weight < 0) {
      throw new MoneyError(
        'INVALID_SPLIT',
        `Weights must be non-negative integers, got ${show(weight)}`,
        { weights },
      );
    }
    totalWeight += BigInt(weight);
  }
  if (totalWeight === 0n) {
    throw new MoneyError('INVALID_SPLIT', 'At least one weight must be positive', { weights });
  }

  const { negative, magnitude } = magnitudeOf(total);
  let assigned = 0n;
  const parts: WeightedPart[] = weights.map((weight, index) => {
    const scaled = magnitude * BigInt(weight);
    const floor = scaled / totalWeight;
    assigned += floor;
    return { index, floor, remainder: scaled % totalWeight };
  });

  const leftover = Number(magnitude - assigned); // 0 <= leftover < weights.length
  const byLargestRemainder = [...parts].sort((a, b) => {
    if (a.remainder === b.remainder) return a.index - b.index;
    return a.remainder > b.remainder ? -1 : 1;
  });
  for (const part of byLargestRemainder.slice(0, leftover)) {
    part.floor += 1n;
  }

  return parts.map((part) =>
    centsFromBigInt(negative ? -part.floor : part.floor, 'allocateByWeights'),
  );
}

/**
 * Split `total` in proportion to a list of line amounts (e.g. spreading an
 * order-level discount across its lines). Amounts must be non-negative cents;
 * at least one must be positive. Delegates to `allocateByWeights`.
 */
export function allocateByAmounts(total: Cents, amounts: readonly Cents[]): Cents[] {
  amounts.forEach((amount, index) => {
    assertCents(amount, `amounts[${index}]`);
  });
  return allocateByWeights(total, amounts);
}
