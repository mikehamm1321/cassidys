import { expect, it } from 'vitest';
import { DriverShiftCommandSchema } from '../src';
const open = {
  type: 'OPEN',
  shiftId: '11111111-1111-4111-8111-111111111111',
  employeeId: '22222222-2222-4222-8222-222222222222',
  bankCents: 2000,
};
it('requires explicit nonnegative safe integer cents for the declared driver bank', () => {
  expect(DriverShiftCommandSchema.safeParse(open).success).toBe(true);
  expect(DriverShiftCommandSchema.safeParse({ ...open, bankCents: 0 }).success).toBe(true);
  for (const bankCents of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, undefined, '2000'])
    expect(DriverShiftCommandSchema.safeParse({ ...open, bankCents }).success).toBe(false);
});
it('requires versions for changes and never permits bank replacement or invented run availability', () => {
  const command = {
    type: 'AVAILABILITY',
    shiftId: open.shiftId,
    expectedVersion: 1,
    availability: 'UNAVAILABLE',
  };
  expect(DriverShiftCommandSchema.safeParse(command).success).toBe(true);
  expect(DriverShiftCommandSchema.safeParse({ ...command, bankCents: 100 }).success).toBe(false);
  expect(DriverShiftCommandSchema.safeParse({ ...command, availability: 'ON_RUN' }).success).toBe(
    false,
  );
  expect(DriverShiftCommandSchema.safeParse({ type: 'CLOSE', shiftId: open.shiftId }).success).toBe(
    false,
  );
});
