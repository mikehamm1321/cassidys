import { describe, expect, it } from 'vitest';
import {
  earnedPoints,
  earningBaseCents,
  pointsToTakeBack,
  reversalFor,
} from '../src/loyalty/index';

/** M8-T10a loyalty points arithmetic, worked by hand. */
describe('loyalty points (M8-T10a)', () => {
  it('earns whole points per whole dollar of the subtotal after discounts', () => {
    // $23.99, no discount, 1 point per dollar: 23 whole dollars.
    expect(earnedPoints(earningBaseCents(2399, 0), 1)).toBe(23);
    // $30.00 less a $4.50 discount = $25.50: 25 points, or 50 at 2 per dollar.
    expect(earningBaseCents(3000, 450)).toBe(2550);
    expect(earnedPoints(2550, 1)).toBe(25);
    expect(earnedPoints(2550, 2)).toBe(50);
    // Exactly $10.00: 10. Under a dollar, or a fully discounted order: nothing.
    expect(earnedPoints(1000, 1)).toBe(10);
    expect(earnedPoints(99, 1)).toBe(0);
    expect(earnedPoints(earningBaseCents(1500, 1500), 1)).toBe(0);
    expect(earnedPoints(-50, 1)).toBe(0);
    expect(earnedPoints(null, 1)).toBe(0);
    expect(earningBaseCents(null, 0)).toBeNull();
    expect(() => earnedPoints(1000, 0)).toThrow();
    expect(() => earnedPoints(1000, 1.5)).toThrow();
  });

  it('takes back points in proportion to the money refunded, the customer keeping fewer', () => {
    // 25 points on a $27.38 order; $10.00 refunded: keeps floor(25 × 17.38 / 27.38) = 15.
    expect(pointsToTakeBack(25, 2738, 1000)).toBe(10);
    // The rest refunded: everything goes back.
    expect(pointsToTakeBack(25, 2738, 2738)).toBe(25);
    // 1 cent of a $23.99 order: keeps floor(23 × 2398 / 2399) = 22, so 1 point goes back.
    expect(pointsToTakeBack(23, 2399, 1)).toBe(1);
    // Half of an even order: 10 of 20.
    expect(pointsToTakeBack(20, 2000, 1000)).toBe(10);
    expect(pointsToTakeBack(25, 2738, 0)).toBe(0);
    expect(pointsToTakeBack(0, 2738, 1000)).toBe(0);
    // More than the total (cannot normally happen) or a zero total: all of it.
    expect(pointsToTakeBack(25, 2738, 5000)).toBe(25);
    expect(pointsToTakeBack(25, 0, 1)).toBe(25);
  });

  it('two partial refunds take back what one refund of the same sum would', () => {
    const first = reversalFor({
      earned: 25,
      orderTotalCents: 2738,
      refundedCents: 1000,
      alreadyRequested: 0,
      balance: 100,
    });
    expect(first).toEqual({ requested: 10, applied: 10, clamped: 0 });
    const second = reversalFor({
      earned: 25,
      orderTotalCents: 2738,
      refundedCents: 2000,
      alreadyRequested: 10,
      balance: 90,
    });
    // One $20.00 refund: keeps floor(25 × 7.38 / 27.38) = 6, takes back 19 = 10 + 9.
    expect(pointsToTakeBack(25, 2738, 2000)).toBe(19);
    expect(second).toEqual({ requested: 9, applied: 9, clamped: 0 });
  });

  it('never takes the balance below zero: the rest is recorded as clamped', () => {
    expect(
      reversalFor({
        earned: 25,
        orderTotalCents: 2738,
        refundedCents: 2738,
        alreadyRequested: 0,
        balance: 4,
      }),
    ).toEqual({ requested: 25, applied: 4, clamped: 21 });
    expect(
      reversalFor({
        earned: 25,
        orderTotalCents: 2738,
        refundedCents: 2738,
        alreadyRequested: 0,
        balance: 0,
      }),
    ).toEqual({ requested: 25, applied: 0, clamped: 25 });
    // Points already clamped are not asked for again by a later refund.
    expect(
      reversalFor({
        earned: 25,
        orderTotalCents: 2738,
        refundedCents: 2738,
        alreadyRequested: 25,
        balance: 50,
      }),
    ).toEqual({ requested: 0, applied: 0, clamped: 0 });
  });
});
