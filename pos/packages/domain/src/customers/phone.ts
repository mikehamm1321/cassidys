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
