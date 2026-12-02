import { describe, expect, it } from 'vitest';
import { formatPhoneForDisplay, phoneDialString } from '../src/customers/phone-display';

describe('phone numbers as staff read them', () => {
  it('shows a stored US number the way people write it', () => {
    expect(formatPhoneForDisplay('+18315550100')).toBe('(831) 555-0100');
    expect(formatPhoneForDisplay(' +18315550100 ')).toBe('(831) 555-0100');
  });

  it.each(['+442079460018', '+1831555010', '+183155501000', '8315550100', 'Unknown', ''])(
    'leaves anything that is not a ten-digit +1 number exactly as stored: %s',
    (stored) => {
      expect(formatPhoneForDisplay(stored)).toBe(stored);
    },
  );

  it('keeps every digit: the formatted text carries the same ten digits in order', () => {
    const digits = formatPhoneForDisplay('+14085550199').replace(/\D/g, '');
    expect(digits).toBe('4085550199');
  });

  it('gives a tel: value with digits and the plus only', () => {
    expect(phoneDialString('+1 (831) 555-0100')).toBe('+18315550100');
    expect(phoneDialString('+18315550100')).toBe('+18315550100');
  });
});
