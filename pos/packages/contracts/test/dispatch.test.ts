import { expect, it } from 'vitest';
import { DispatchCommandSchema } from '../src';
const id = '11111111-1111-4111-8111-111111111111';
const stop = { orderId: id, expectedRevision: 4 };
const depart = { type: 'DEPART', runId: id, shiftId: id, expectedShiftVersion: 1, stops: [stop] };
it('bounds explicit groups, refuses duplicate stops and requires current versions', () => {
  expect(DispatchCommandSchema.safeParse(depart).success).toBe(true);
  for (const stops of [
    [],
    [stop, stop],
    [stop, stop, stop, stop],
    [{ ...stop, expectedRevision: 0 }],
  ])
    expect(DispatchCommandSchema.safeParse({ ...depart, stops }).success).toBe(false);
  expect(
    DispatchCommandSchema.safeParse({ ...depart, expectedShiftVersion: undefined }).success,
  ).toBe(false);
});
it('keeps delivery/return explicit and never accepts payment or bank fields', () => {
  const deliver = { type: 'DELIVER', runId: id, expectedVersion: 1, ...stop };
  expect(DispatchCommandSchema.safeParse(deliver).success).toBe(true);
  expect(DispatchCommandSchema.safeParse({ ...deliver, cashCollectedCents: 2000 }).success).toBe(
    false,
  );
  expect(
    DispatchCommandSchema.safeParse({ type: 'RETURN', runId: id, expectedVersion: 2 }).success,
  ).toBe(true);
  expect(DispatchCommandSchema.safeParse({ type: 'RETURN', runId: id }).success).toBe(false);
});
