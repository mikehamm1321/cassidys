import type { Adjustment, PricedLine } from '@cassidys/contracts';
import { allocateByAmounts, cents, type Cents } from '@cassidys/domain';

const byLineId = (a: { lineId: string }, b: { lineId: string }): number =>
  a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0;

/**
 * Spread a discount across the lines it applies to, proportionally to what
 * each line still has taxable (largest-remainder allocation, so the shares
 * sum exactly to the discount). Updates discountCents / taxableCents in place
 * and never takes a line below zero. The adjustment's cents are set to what the
 * lines actually took, so the quote's discount always equals the sum of the
 * line discounts (A9-01). Returns that amount.
 */
export function applyDiscountToLines(
  lines: PricedLine[],
  adjustment: Adjustment,
  weightsCents?: ReadonlyMap<string, number>,
): Cents {
  if (adjustment.cents >= 0) return cents(0);
  // Largest-remainder ties are broken by position, so allocate in lineId order:
  // the same cart quotes the same way however its lines are ordered.
  const targets = lines
    .filter((l) => adjustment.lineIds.includes(l.lineId) && l.taxableCents > 0)
    .sort(byLineId);
  if (targets.length === 0) {
    adjustment.cents = 0;
    return cents(0);
  }

  const weights = targets.map((l) =>
    cents(Math.max(0, weightsCents?.get(l.lineId) ?? l.taxableCents)),
  );
  const allZero = weights.every((w) => w === 0);
  const amount: Cents = cents(
    Math.min(
      -adjustment.cents,
      targets.reduce((s, l) => s + l.taxableCents, 0),
    ),
  );
  const shares = allocateByAmounts(
    amount,
    allZero ? targets.map((l) => cents(l.taxableCents)) : weights,
  );

  let applied = 0;
  targets.forEach((line, i) => {
    let share = shares[i] ?? cents(0);
    if (share > line.taxableCents) share = cents(line.taxableCents);
    line.discountCents += share;
    line.taxableCents -= share;
    applied += share;
  });
  adjustment.cents = applied === 0 ? 0 : -applied; // no -0 in the quote
  return cents(applied);
}
