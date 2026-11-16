/**
 * How a stored phone number is shown to staff. Stored numbers are E.164 (`+18315550100`);
 * a US or Canadian number reads `(831) 555-0100`, anything else is left as stored so a
 * digit is never dropped or invented. Display only: never use the result as a lookup key.
 * No dependency on the phone library, so a screen that only shows numbers stays small.
 */
export function formatPhoneForDisplay(stored: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(stored.trim());
  if (!match) return stored;
  return `(${match[1]}) ${match[2]}-${match[3]}`;
}

/** The value for a `tel:` link: digits and a leading plus only. */
export function phoneDialString(stored: string): string {
  return stored.replace(/[^\d+]/g, '');
}
