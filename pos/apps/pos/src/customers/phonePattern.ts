/**
 * N-2 (owner, 2026-11-24): a phone is typed into a fixed pattern, in the form the tickets and
 * every screen already print (`formatPhoneForDisplay` in @cassidys/domain): `(831) 555-0142`.
 * Only digits count; at most ten. A leading 1 on eleven digits, or after a "+", is the country
 * code and is dropped. Pure functions, no phone library: the hub's own rule
 * (`normalizeCustomerPhone`) still decides what is a phone number.
 *
 * A number that does not fit the pattern (an international or odd stored number, E.164 such as
 * `+442071234567`) is never forced into it: see `fitsPhonePattern`.
 */

/** The empty box's hint. Not the only instruction: the label and the refusal message say it too. */
export const PHONE_PATTERN_HINT = '(___) ___-____';
export const PHONE_PATTERN_DIGITS = 10;

const onlyDigits = (text: string) => text.replace(/\D/g, '');
const PLUS_ONE = /^\s*\+\s*1/;
const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9';

/** Text in, digits out: the country code dropped, at most ten digits. */
export function phonePatternDigits(text: string): string {
  let digits = onlyDigits(text);
  if (PLUS_ONE.test(text) || (digits.length >= 11 && digits.startsWith('1')))
    digits = digits.slice(1);
  return digits.slice(0, PHONE_PATTERN_DIGITS);
}

/** Digits in, text out: `(831`, `(831) 5`, `(831) 555-0`, `(831) 555-0142`. */
export function formatPhonePattern(digits: string): string {
  const d = onlyDigits(digits).slice(0, PHONE_PATTERN_DIGITS);
  if (d.length === 0) return '';
  if (d.length <= 3) return `(${d}`;
  if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/**
 * Does this text take the pattern without losing anything? Stored numbers are E.164: a `+1`
 * with up to ten digits does (`+18315550142` reads `(831) 555-0142`); any other `+` number is an
 * international number and does not. Text without a "+" does when it holds only phone
 * characters and at most ten digits (eleven with a leading 1). Anything else is shown and kept
 * exactly as it is, so no digit is ever dropped from a stored number.
 */
export function fitsPhonePattern(text: string): boolean {
  if (text.trim() === '') return true;
  if (!/^[\d\s().+-]*$/.test(text)) return false;
  const digits = onlyDigits(text);
  if (text.trim().startsWith('+')) return /^1\d{0,10}$/.test(digits);
  if (text.includes('+')) return false;
  return digits.length <= 10 || (digits.length === 11 && digits.startsWith('1'));
}

/**
 * What the hub's phone search is given: the clean digits of a number in the pattern (the hub
 * reads `831` as `+1831`, `8315550142` as `+18315550142`), or an international number as is.
 */
export function phoneLookupQuery(text: string): string {
  return fitsPhonePattern(text) ? phonePatternDigits(text) : text.trim();
}

/** The caret position just after the n-th digit of the shown text (0: the start). */
export function caretAfterDigit(shown: string, count: number): number {
  if (count <= 0) return 0;
  let seen = 0;
  for (let i = 0; i < shown.length; i += 1) {
    if (isDigit(shown[i])) {
      seen += 1;
      if (seen === count) return i + 1;
    }
  }
  return shown.length;
}

export interface PhoneEdit {
  /** The digits now in the box. */
  digits: string;
  /** How many of them are before the caret. */
  caret: number;
}

const dropDigit = (digits: string, index: number) =>
  index < 0 || index >= digits.length ? digits : digits.slice(0, index) + digits.slice(index + 1);

/**
 * One edit of the box: `shown` is the pattern text before it, `text` the box's text after the
 * browser's own edit, `caret` the caret in `text`. `direction` is which way a deletion went.
 * - A bracket, space or dash removed on its own takes the digit next to it instead (backspace:
 *   the one before; Delete: the one after), so backspace always takes a digit.
 * - Typing into a full box is ignored (an eleventh digit), unless it makes eleven digits that
 *   start with 1: that 1 is the country code.
 * - Anything else (a paste or a scan over the box) is read as a whole number.
 */
export function editPhoneDigits(
  shown: string,
  text: string,
  caret: number,
  direction: 'backward' | 'forward' = 'backward',
): PhoneEdit {
  const previous = onlyDigits(shown);
  let digits = onlyDigits(text);
  let before = onlyDigits(text.slice(0, caret)).length;

  // A formatting character deleted on its own: take the digit beside it.
  if (
    digits === previous &&
    text.length === shown.length - 1 &&
    !isDigit(shown[caret]) &&
    text === shown.slice(0, caret) + shown.slice(caret + 1)
  ) {
    if (direction === 'forward') return { digits: dropDigit(previous, before), caret: before };
    if (before === 0) return { digits: previous, caret: 0 };
    return { digits: dropDigit(previous, before - 1), caret: before - 1 };
  }

  if (PLUS_ONE.test(text) || (digits.length >= 11 && digits.startsWith('1'))) {
    digits = digits.slice(1);
    before = Math.max(0, before - 1);
  }
  if (digits.length <= PHONE_PATTERN_DIGITS) return { digits, caret: before };

  // Characters inserted into what was shown (typing, or a paste at the caret): keep only as
  // many new digits as there is room for. Otherwise the whole box was replaced.
  let prefix = 0;
  while (prefix < shown.length && prefix < text.length && shown[prefix] === text[prefix])
    prefix += 1;
  let suffix = 0;
  while (
    suffix < shown.length - prefix &&
    suffix < text.length - prefix &&
    shown[shown.length - 1 - suffix] === text[text.length - 1 - suffix]
  )
    suffix += 1;
  if (prefix + suffix === shown.length) {
    const head = onlyDigits(shown.slice(0, prefix));
    const tail = onlyDigits(shown.slice(prefix));
    const room = Math.max(0, PHONE_PATTERN_DIGITS - previous.length);
    const inserted = onlyDigits(text.slice(prefix, text.length - suffix)).slice(0, room);
    const caretDigits = Math.min(before, head.length + inserted.length);
    return { digits: head + inserted + tail, caret: caretDigits };
  }
  return {
    digits: digits.slice(0, PHONE_PATTERN_DIGITS),
    caret: Math.min(before, PHONE_PATTERN_DIGITS),
  };
}
