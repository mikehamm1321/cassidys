/**
 * Card numbers never rest in this system (BLUEPRINT §4; audit 2026-11-19, A6-02). A customer
 * on the website, a caller through the phone agent, or a cashier can still type one into a
 * note ("card 4111 1111 1111 1111, please charge"), and a note is stored with the order for
 * good, printed on the kitchen ticket and shown on the kitchen screen. So every free-text
 * field that comes from outside takes the number out as it is read.
 *
 * A card number here is 13 to 19 digits, written together or in groups split by single
 * spaces or dashes, that pass the Luhn check every payment card passes. Phone numbers (10 or
 * 11 digits) and order numbers are too short to match.
 */
const CANDIDATE = /\d(?:[ -]?\d){12,18}/g;

/** Never longer than the shortest number it replaces (13), so a masked text still fits its field. */
export const CARD_NUMBER_MARK = '[card number]';

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * The card numbers inside a run of digits. A run can be longer than one number ("…1111 12 28"
 * runs the expiry into it), so every 13 to 19 digit stretch that starts where the run starts
 * is tried, longest first, then the search moves on.
 */
function spansIn(run: string, offset: number): { start: number; end: number }[] {
  // Positions of the digits within the run.
  const at: number[] = [];
  for (let i = 0; i < run.length; i += 1)
    if (run.charCodeAt(i) >= 48 && run.charCodeAt(i) <= 57) at.push(i);
  const digits = at.map((i) => run.charAt(i)).join('');
  const found: { start: number; end: number }[] = [];
  let from = 0;
  while (digits.length - from >= 13) {
    let matched = 0;
    for (let length = Math.min(19, digits.length - from); length >= 13; length -= 1) {
      if (luhn(digits.slice(from, from + length))) {
        matched = length;
        break;
      }
    }
    if (matched === 0) {
      from += 1;
      continue;
    }
    const first = at[from];
    const last = at[from + matched - 1];
    if (first !== undefined && last !== undefined)
      found.push({ start: offset + first, end: offset + last + 1 });
    from += matched;
  }
  return found;
}

function spans(text: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  for (const match of text.matchAll(CANDIDATE)) found.push(...spansIn(match[0], match.index));
  return found;
}

/** Does this text hold something that reads as a payment card number? */
export function hasCardNumber(text: string): boolean {
  return spans(text).length > 0;
}

/** The text with every card number replaced by CARD_NUMBER_MARK; other text is untouched. */
export function maskCardNumbers(text: string): string {
  const found = spans(text);
  if (found.length === 0) return text;
  let out = '';
  let from = 0;
  for (const { start, end } of found) {
    out += text.slice(from, start) + CARD_NUMBER_MARK;
    from = end;
  }
  return out + text.slice(from);
}
