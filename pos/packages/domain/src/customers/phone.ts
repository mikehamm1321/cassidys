import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js';

/** Offline normalization, not ownership/reachability verification. Never log the input. */
export function normalizeCustomerPhone(input: string, defaultCountry: CountryCode = 'US'): string {
  const invalid = () =>
    new Error(
      'Enter a complete phone number with country or area code; extensions are not supported',
    );
  if (input.length > 100 || !/^[+\d\s().-]+$/.test(input)) throw invalid();
  const phone = parsePhoneNumberFromString(input, { defaultCountry, extract: false });
  if (!phone || phone.ext || !phone.isPossible() || !/^\+[1-9]\d{1,14}$/.test(phone.number))
    throw invalid();
  return phone.number;
}

/** Prefix search uses US national input or an explicit international + prefix. */
export function customerPhonePrefix(input: string): string {
  const value = input.trim();
  const invalid = () =>
    new Error('Enter at least three phone digits; use + for an international number');
  if (value.length > 100 || !/^\+?[\d\s().-]+$/.test(value)) throw invalid();
  const digits = value.replace(/\D/g, '');
  if (digits.length < 3 || digits.length > 15) throw invalid();
  if (value.startsWith('+')) {
    if (digits.startsWith('0')) throw invalid();
    return `+${digits}`;
  }
  if (digits.length > 11 || (digits.length === 11 && !digits.startsWith('1'))) throw invalid();
  return `+${digits.startsWith('1') ? '' : '1'}${digits}`;
}
