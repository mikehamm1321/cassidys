/**
 * Card numbers never rest in this system (BLUEPRINT §4; audit 2026-11-19, A6-02). A customer
 * on the website, a caller through the phone agent, or a cashier can still type one into a
 * note ("card 4111 1111 1111 1111, please charge"), and a note is stored with the order for
 * good, printed on the kitchen ticket and shown on the kitchen screen. So every free-text
 * field that comes from outside takes the number out as it is read.
 *
 * A card number here is what a person types: groups of digits (plain or full-width) split
 * by up to three spaces, new lines, dots, dashes, slashes, underscores or middle dots, that
 * together start like a payment card of a known network, have that network's length and
 * pass the Luhn check every card passes. Whole groups are tried, never a slice of one, so two
 * phone numbers side by side are not taken for a card. A number split between two fields is
 * not found; nothing here can know the two belong together.
 */

/** Never longer than the shortest number it replaces (13), so a masked text still fits its field. */
export const CARD_NUMBER_MARK = '[card number]';

/** How each network's numbers start, and how long they are. */
const NETWORKS: readonly { starts: RegExp; lengths: readonly number[] }[] = [
  { starts: /^4/, lengths: [13, 16, 19] }, // Visa
  { starts: /^(5[1-5]|222[1-9]|22[3-9]|2[3-6]|27[01]|2720)/, lengths: [16] }, // Mastercard
  { starts: /^3[47]/, lengths: [15] }, // American Express
  { starts: /^(6011|65|64[4-9]|62)/, lengths: [16, 17, 18, 19] }, // Discover, UnionPay
  { starts: /^(36|38|30[0-5])/, lengths: [14, 16] }, // Diners Club
  { starts: /^35/, lengths: [16, 17, 18, 19] }, // JCB
];

const SEPARATOR = /[\s.\-/_·]/;
const MAX_GAP = 3;

/** The ASCII digit a character stands for (plain or full-width), or undefined. */
function digitOf(char: string): string | undefined {
  const code = char.charCodeAt(0);
  if (code >= 0x30 && code <= 0x39) return char;
  if (code >= 0xff10 && code <= 0xff19) return String(code - 0xff10);
  return undefined;
}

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

function isCard(digits: string): boolean {
  return (
    NETWORKS.some((n) => n.lengths.includes(digits.length) && n.starts.test(digits)) && luhn(digits)
  );
}

interface Group {
  digits: string;
  start: number;
  end: number;
}

/** Runs of digit groups; a run ends at anything that is not a digit or a short separator. */
function runs(text: string): Group[][] {
  const found: Group[][] = [];
  let run: Group[] = [];
  let group: Group | undefined;
  let gap = 0;
  const closeRun = (): void => {
    if (run.length > 0) found.push(run);
    run = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    const digit = digitOf(char);
    if (digit !== undefined) {
      if (group === undefined) {
        group = { digits: '', start: i, end: i };
        run.push(group);
      }
      group.digits += digit;
      group.end = i + 1;
      gap = 0;
    } else if (SEPARATOR.test(char) && run.length > 0 && gap < MAX_GAP) {
      group = undefined;
      gap += 1;
    } else {
      group = undefined;
      gap = 0;
      closeRun();
    }
  }
  closeRun();
  return found;
}

function spans(text: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  for (const run of runs(text)) {
    let from = 0;
    while (from < run.length) {
      const first = run[from];
      if (first === undefined) break;
      // The longest stretch of whole groups from here that reads as a card. A single group
      // may also carry the security code typed straight after the number, so its start is
      // tried at each card length.
      let digits = '';
      let matchedTo = -1;
      let matchedEnd = first.end;
      for (let to = from; to < run.length; to += 1) {
        const next = run[to];
        if (next === undefined) break;
        digits += next.digits;
        if (digits.length > 19) break;
        if (isCard(digits)) {
          matchedTo = to;
          matchedEnd = next.end;
        }
      }
      if (matchedTo === -1 && first.digits.length > 13 && first.digits.length <= 23) {
        for (let length = Math.min(19, first.digits.length - 1); length >= 13; length -= 1) {
          if (isCard(first.digits.slice(0, length))) {
            matchedTo = from;
            // Digits and positions run one to one inside a group.
            matchedEnd = first.start + length;
            break;
          }
        }
      }
      if (matchedTo === -1) {
        from += 1;
        continue;
      }
      found.push({ start: first.start, end: matchedEnd });
      from = matchedTo + 1;
    }
  }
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
