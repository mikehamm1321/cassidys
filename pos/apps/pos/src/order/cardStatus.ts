import type { CheckoutStatus } from '../api';

/** Booked: the hub applied the capture to the order (not just saw capture evidence). */
export const isPaid = (s: CheckoutStatus): boolean =>
  s.state === 'CAPTURED' && s.exception === null;

/**
 * True when `next` must not replace `current`: an older reply for the same attempt that
 * arrived late (a poll that crossed a staff action). A finished payment never goes back
 * to open, a retry's generation never goes back, and an older observation never wins.
 */
export function isStale(current: CheckoutStatus | null, next: CheckoutStatus): boolean {
  if (current === null) return false;
  if (current.attemptId !== next.attemptId) return false;
  if (current.state !== 'RESERVED' && next.state === 'RESERVED') return true;
  if (next.generation < current.generation) return true;
  return (
    current.lastObservedAt !== null &&
    next.lastObservedAt !== null &&
    Date.parse(next.lastObservedAt) < Date.parse(current.lastObservedAt)
  );
}
