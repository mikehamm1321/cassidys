import { expect, it } from 'vitest';
import { DispatchCommandSchema } from '../src';
const id = '11111111-1111-4111-8111-111111111111';
const stop = { orderId: id, expectedRevision: 4 };
const depart = { type: 'DEPART', runId: id, shiftId: id, expectedShiftVersion: 1, stops: [stop] };
it('requires explicit failure reasons and manager retry readiness without financial fields', () => {
  for (const type of ['REPORT_FAILURE', 'RESOLVE_RETRY', 'RESOLVE_CANCEL']) {
    const command = {
      type,
      runId: id,
      expectedVersion: 2,
      ...stop,
      reason: 'No answer',
      ...(type === 'RESOLVE_RETRY' ? { foodReady: true } : {}),
    };
    expect(DispatchCommandSchema.safeParse(command).success).toBe(true);
    for (const reason of ['', '   ', 'x'.repeat(201)])
      expect(DispatchCommandSchema.safeParse({ ...command, reason }).success).toBe(false);
    expect(DispatchCommandSchema.safeParse({ ...command, refundCents: 100 }).success).toBe(false);
    if (type === 'RESOLVE_RETRY')
      for (const foodReady of [false, undefined])
        expect(DispatchCommandSchema.safeParse({ ...command, foodReady }).success).toBe(false);
  }
});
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
