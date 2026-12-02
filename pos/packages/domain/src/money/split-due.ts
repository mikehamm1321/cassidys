/**
 * M6-T07: sharing what an order still owes between several payments (a split check). The
 * hub's total stays the only total: these functions only cut the amount due into shares
 * that add back to it exactly, so a screen can propose "three ways" or "by item" and each
 * share is then recorded as one payment the hub checks against the balance.
 */
import { allocate, allocateByAmounts } from './allocate';
import { assertCents, MoneyError, show, subtract, sum, ZERO, type Cents } from './cents';

/** More ways than this is not a split check, it is a mistake. */
export const MAX_SPLIT_WAYS = 20;

export type SplitPlan =
  /** The same for everyone; the odd cents go on the last shares. */
  | { kind: 'EVEN'; ways: number }
  /** Amounts as typed, in order; one more share takes whatever is left. */
  | { kind: 'AMOUNTS'; amounts: readonly Cents[] }
  /**
   * By item: one entry per guest, the sum of that guest's lines (before tax and fees).
   * Each guest pays the same part of the amount due as their lines are of all the lines,
   * so tax, fees and order discounts follow the food (largest remainder, earlier guest
   * first on a tie).
   */
  | { kind: 'ITEMS'; groups: readonly Cents[] };

function refuse(message: string, context: Record<string, unknown>): never {
  throw new MoneyError('INVALID_SPLIT', message, context);
}

/**
 * The shares of `due`, in order. They always add up to `due` and every share is at least
 * one cent; a plan that cannot give that is refused with `INVALID_SPLIT`.
 */
export function splitDue(due: Cents, plan: SplitPlan): Cents[] {
  assertCents(due, 'due');
  if (due <= 0) refuse(`Nothing is due to split, got ${show(due)}`, { due });
  let shares: Cents[];
  if (plan.kind === 'EVEN') {
    if (!Number.isSafeInteger(plan.ways) || plan.ways < 2)
      refuse(`A split needs at least two ways, got ${show(plan.ways)}`, { ways: plan.ways });
    if (plan.ways > MAX_SPLIT_WAYS)
      refuse(`A split has at most ${MAX_SPLIT_WAYS} ways`, { ways: plan.ways });
    shares = allocate(due, plan.ways);
  } else if (plan.kind === 'AMOUNTS') {
    if (plan.amounts.length < 1 || plan.amounts.length > MAX_SPLIT_WAYS - 1)
      refuse('A split by amount needs between 1 and 19 typed amounts', {
        count: plan.amounts.length,
      });
    plan.amounts.forEach((amount, index) => {
      assertCents(amount, `amounts[${index}]`);
    });
    const typed = sum(plan.amounts);
    if (typed >= due)
      refuse('The typed amounts must leave something for the last share', { due, typed });
    shares = [...plan.amounts, subtract(due, typed)];
  } else {
    if (plan.groups.length < 2 || plan.groups.length > MAX_SPLIT_WAYS)
      refuse(`A split by item needs between 2 and ${MAX_SPLIT_WAYS} guests`, {
        count: plan.groups.length,
      });
    plan.groups.forEach((group, index) => {
      assertCents(group, `groups[${index}]`);
    });
    if (plan.groups.some((group) => group <= ZERO))
      refuse('Every guest in a split by item needs items that cost something', {
        groups: [...plan.groups],
      });
    shares = allocateByAmounts(due, plan.groups);
  }
  if (shares.some((share) => share <= ZERO))
    refuse('Every share of a split must be at least one cent', { due, shares });
  return shares;
}
