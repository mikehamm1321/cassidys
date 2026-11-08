import { beforeEach, expect, it } from 'vitest';
import { cashPendingPrefix, readCashPending } from '../src/cash/pending';
const scope = { locationId: 'one', employeeId: 'driver', deviceId: 'terminal' };
const prefix = cashPendingPrefix(scope),
  key = '11111111-1111-4111-8111-111111111111';
const saved = {
  key,
  command: { type: 'DECLARE_CASH_TIPS', shiftId: key, expectedVersion: 0, amountCents: 0 },
};
beforeEach(() => {
  localStorage.clear();
});
it('isolates pending cash by location, device and employee and preserves its exact command', () => {
  localStorage.setItem(`${prefix}${key}`, JSON.stringify(saved));
  expect(readCashPending(localStorage, prefix)).toEqual(saved);
  for (const other of [
    { ...scope, locationId: 'two' },
    { ...scope, employeeId: 'other' },
    { ...scope, deviceId: 'other' },
  ])
    expect(readCashPending(localStorage, cashPendingPrefix(other))).toBeUndefined();
});
it('blocks recovery of corrupted keys, unknown commands and fractional amounts without deleting them', () => {
  for (const value of [
    { ...saved, key: 'wrong' },
    { ...saved, command: { type: 'CARD_TIP_EARNED', amountCents: 500 } },
    { ...saved, command: { ...saved.command, amountCents: 0.5 } },
  ]) {
    localStorage.setItem(`${prefix}${key}`, JSON.stringify(value));
    expect(() => readCashPending(localStorage, prefix)).toThrow();
    expect(localStorage.length).toBe(1);
  }
});
