import { beforeEach, expect, it } from 'vitest';
import {
  driverPendingKey,
  readDriverPending,
  writeDriverPending,
  clearDriverPending,
} from '../src/drivers/pending';
const saved = (suffix: string) => ({
  key: `11111111-1111-4111-8111-11111111111${suffix}`,
  command: {
    type: 'OPEN' as const,
    shiftId: `22222222-2222-4222-8222-22222222222${suffix}`,
    employeeId: '33333333-3333-4333-8333-333333333333',
    bankCents: 2000,
  },
});
beforeEach(() => {
  localStorage.clear();
});
it('keeps staff/device and concurrent-tab commands separate, removing only acknowledged keys', () => {
  const prefix = driverPendingKey('staff', 'device');
  writeDriverPending(prefix, saved('1'));
  writeDriverPending(prefix, saved('2'));
  expect(readDriverPending(prefix)).toEqual(saved('1'));
  clearDriverPending(prefix, saved('1').key);
  expect(readDriverPending(prefix)).toEqual(saved('2'));
  expect(readDriverPending(driverPendingKey('other', 'device'))).toBeUndefined();
  expect(readDriverPending(driverPendingKey('staff', 'other'))).toBeUndefined();
});
it('retains corrupt commands and fails closed instead of allowing replacement', () => {
  const prefix = driverPendingKey('staff', 'device');
  localStorage.setItem(`${prefix}.${saved('1').key}`, '{bad');
  expect(() => readDriverPending(prefix)).toThrow();
  expect(localStorage.length).toBe(1);
});
