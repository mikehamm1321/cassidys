import { expect, it } from 'vitest';
import { CloseBusinessDayRequestSchema, DailyCloseReadinessSchema } from '../src/business-day';

it('requires a real business date and the hub review token, without client totals or drawer counts', () => {
  const request = { businessDate: '2026-11-10', reviewToken: 'a'.repeat(64) };
  expect(CloseBusinessDayRequestSchema.parse(request)).toEqual(request);
  for (const wrong of [
    { businessDate: '2026-02-30' },
    { reviewToken: 'guessed' },
    { cashCents: 1000 },
    { countedCents: 2000 },
    { locationId: 'another-shop' },
  ])
    expect(CloseBusinessDayRequestSchema.safeParse({ ...request, ...wrong }).success).toBe(false);
});
it('readiness counts are nonnegative integers and ready means every blocking count is zero', () => {
  const ready = {
    ready: true,
    openOrders: 0,
    pendingPayments: 0,
    pendingRefunds: 0,
    unsettledDrivers: 0,
  };
  expect(DailyCloseReadinessSchema.parse(ready)).toEqual(ready);
  expect(DailyCloseReadinessSchema.safeParse({ ...ready, openOrders: 1 }).success).toBe(false);
  expect(DailyCloseReadinessSchema.safeParse({ ...ready, ready: false }).success).toBe(false);
  expect(
    DailyCloseReadinessSchema.safeParse({ ...ready, ready: false, unsettledDrivers: 1 }).success,
  ).toBe(true);
  for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    expect(DailyCloseReadinessSchema.safeParse({ ...ready, openOrders: count }).success).toBe(
      false,
    );
});
