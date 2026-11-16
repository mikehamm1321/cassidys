import { expect, it } from 'vitest';
import type { DispatchOrder } from '@cassidys/contracts';
import { amount, dialString, phoneForDisplay } from '../src/format';

it('shows a stored +1 number the way @cassidys/domain does, anything else as stored', () => {
  expect(phoneForDisplay('+18315550100')).toBe('(831) 555-0100');
  expect(phoneForDisplay(' +18315550100 ')).toBe('(831) 555-0100');
  expect(phoneForDisplay('+448315550100')).toBe('+448315550100');
  expect(phoneForDisplay('555-0100')).toBe('555-0100');
});
it('dials digits and a leading plus only', () => {
  expect(dialString('+1 (831) 555-0100')).toBe('+18315550100');
  expect(dialString('831.555.0100 ext')).toBe('8315550100');
});
it('says what to collect only when the whole total is owed', () => {
  const order = (paymentStatus: DispatchOrder['paymentStatus']) =>
    ({ paymentStatus, totalCents: 2450 }) as DispatchOrder;
  expect(amount(order('UNPAID'))).toBe('Collect $24.50');
  expect(amount(order('PAID'))).toBe('Paid');
  expect(amount(order('COMPED'))).toBe('No charge');
  for (const status of ['PARTIALLY_PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'] as const) {
    expect(amount(order(status))).toMatch(/: check with the shop what to collect$/);
    expect(amount(order(status))).not.toContain('$');
  }
});
