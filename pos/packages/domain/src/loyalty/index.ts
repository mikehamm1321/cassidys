/**
 * M8-T10a loyalty points rules (pure, integer math only). The database store applies them;
 * nothing here reads a clock or the database.
 */

/**
 * Points for one completed order: whole points per whole dollar of the subtotal after
 * discounts, before tax, fees and tips. Cents below a dollar earn nothing ($23.99 is 23
 * dollars). A missing or negative base earns nothing.
 */
export function earnedPoints(baseCents: number | null, pointsPerDollar: number): number {
  if (!Number.isSafeInteger(pointsPerDollar) || pointsPerDollar < 1)
    throw new Error('pointsPerDollar must be a whole number of at least 1');
  if (baseCents === null || !Number.isSafeInteger(baseCents) || baseCents <= 0) return 0;
  return Math.floor(baseCents / 100) * pointsPerDollar;
}

/** The cents an order earns on: subtotal after discounts (null when the order has no price). */
export function earningBaseCents(
  subtotalCents: number | null,
  discountCents: number | null,
): number | null {
  if (subtotalCents === null) return null;
  return subtotalCents - (discountCents ?? 0);
}

/**
 * Points that refunds of `refundedCents` in all (this one included) should have taken back
 * from an order that earned `earned` points on a total of `orderTotalCents`. The customer
 * keeps floor(earned × (total − refunded) / total): rounding always leaves them the fewer
 * points. Computed on the running total of refunds, so several partial refunds take back
 * exactly what one refund of the same sum would.
 */
export function pointsToTakeBack(
  earned: number,
  orderTotalCents: number,
  refundedCents: number,
): number {
  if (earned <= 0) return 0;
  if (orderTotalCents <= 0 || refundedCents >= orderTotalCents) return earned;
  if (refundedCents <= 0) return 0;
  const kept = (BigInt(earned) * BigInt(orderTotalCents - refundedCents)) / BigInt(orderTotalCents);
  return earned - Number(kept);
}

/**
 * One refund's reversal. `requested`: what this refund takes back (the running target less
 * what earlier refunds of the order already asked for, applied or clamped). `applied`: what
 * the balance allows; a reversal never takes the balance below zero. `clamped`: the rest,
 * recorded and not asked for again.
 */
export function reversalFor(input: {
  earned: number;
  orderTotalCents: number;
  /** Refunds of the order recorded so far, this one included. */
  refundedCents: number;
  /** Points earlier refunds of this order asked for (applied plus clamped). */
  alreadyRequested: number;
  balance: number;
}): { requested: number; applied: number; clamped: number } {
  const target = pointsToTakeBack(input.earned, input.orderTotalCents, input.refundedCents);
  const requested = Math.max(0, target - input.alreadyRequested);
  const applied = Math.min(requested, Math.max(0, input.balance));
  return { requested, applied, clamped: requested - applied };
}
