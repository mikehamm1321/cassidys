import type { Adjustment, PricedLine } from '@cassidys/contracts';
import { allocateByAmounts, cents, type Cents } from '@cassidys/domain';

/**
 * Spread a discount across the lines it applies to, proportionally to what
 * each line still has taxable (largest-remainder allocation, so the shares
 * sum exactly to the discount). Updates discountCents / taxableCents in place
 * and never takes a line below zero.
 */
export function applyDiscountToLines(
  lines: PricedLine[],
  adjustment: Adjustment,
  weightsCents?: ReadonlyMap<string, number>,
): void {
  if (adjustment.cents >= 0) return;
  const targets = lines.filter((l) => adjustment.lineIds.includes(l.lineId) && l.taxableCents > 0);
  if (targets.length === 0) return;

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

  targets.forEach((line, i) => {
    let share = shares[i] ?? cents(0);
    if (share > line.taxableCents) share = cents(line.taxableCents);
    line.discountCents += share;
    line.taxableCents -= share;
  });
}
