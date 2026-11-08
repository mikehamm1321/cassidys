import { describe, expect, it } from 'vitest';
import { normalizeCustomerPhone } from '../src/customers/phone';

describe('customer phone normalization', () => {
  it.each(['(831) 555-0100', '831.555.0100', '1-831-555-0100', '+1 831 555 0100'])(
    'normalizes %s to one E.164 lookup key',
    (input) => {
      expect(normalizeCustomerPhone(input)).toBe('+18315550100');
    },
  );
  it('accepts explicit international numbers and an explicit default country', () => {
    expect(normalizeCustomerPhone('+44 20 7946 0018')).toBe('+442079460018');
    expect(normalizeCustomerPhone('020 7946 0018', 'GB')).toBe('+442079460018');
  });
  it.each([
    '',
    '5550100',
    '911',
    '+0008315550100',
    '+183155501001234567',
    'Call 8315550100',
    '8315550100 ext 9',
    '8315550100/8315550101',
    '1-800-FLOWERS',
  ])(
    'rejects ambiguous, incomplete or unsupported input without silently dropping data: %s',
    (input) => {
      expect(() => normalizeCustomerPhone(input)).toThrow('Enter a complete phone number');
    },
  );
});
