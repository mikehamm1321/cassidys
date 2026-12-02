/**
 * Formatting and parsing of cents as decimal strings.
 *
 * No `Intl`, so output is identical on every terminal, hub and CI runner, and
 * no `parseFloat`/`Number()` on the input, so "15.99" becomes exactly 1599
 * cents by digit scaling rather than via a binary double.
 */

import { assertCents, centsFromBigInt, magnitude, MoneyError, show, type Cents } from './cents';

export interface FormatCentsOptions {
  /** Prefix placed after the sign. Default `$`. */
  readonly currencySymbol?: string;
  /** When true, positive amounts get a leading `+`. Zero never gets a sign. */
  readonly showSign?: boolean;
}

/** Splits a non-negative magnitude into whole-dollar digits and two cent digits. */
function splitDigits(magnitude: number): { whole: string; fraction: string } {
  // String() of a safe integer is plain decimal digits (no exponent below 1e21).
  const digits = String(magnitude).padStart(3, '0');
  return { whole: digits.slice(0, -2), fraction: digits.slice(-2) };
}

function groupThousands(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * `1234` → `$12.34`, `-5` → `-$0.05`, `0` → `$0.00`, `123456` → `$1,234.56`.
 */
export function formatCents(amount: Cents, opts: FormatCentsOptions = {}): string {
  assertCents(amount);
  const symbol = opts.currencySymbol ?? '$';
  const showSign = opts.showSign ?? false;
  const negative = amount < 0;
  const { whole, fraction } = splitDigits(magnitude(amount));
  const sign = negative ? '-' : showSign && amount > 0 ? '+' : '';
  return `${sign}${symbol}${groupThousands(whole)}.${fraction}`;
}

/** `1599` → `"15.99"`, `-5` → `"-0.05"`; no symbol, no grouping, always 2 decimals. */
export function centsToDecimalString(amount: Cents): string {
  assertCents(amount);
  const negative = amount < 0;
  const { whole, fraction } = splitDigits(magnitude(amount));
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** Digits with optional standard thousands grouping, then an optional 1–2 digit fraction. */
const DECIMAL_BODY = /^(?:\d{1,3}(?:,\d{3})+|\d*)(?:\.\d{1,2})?$/;

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const CHAR_CODE_ZERO = 48;

function invalidDecimal(input: unknown, reason: string): MoneyError {
  return new MoneyError(
    'INVALID_DECIMAL',
    `Cannot parse ${show(input)} as a decimal amount: ${reason}`,
    {
      input,
      reason,
    },
  );
}

/**
 * Exact parse of a decimal money string (CSV / menu import).
 *
 * Accepts `"15.99"`, `"15"`, `"0.5"`, `".5"`, `" $15.99 "`, `"-2.00"`,
 * `"+3"`, `"-$2.00"`, `"1,234.56"`. Rejects (with `INVALID_DECIMAL`) more
 * than two decimals, letters, empty input, `NaN`, exponent notation, a
 * trailing `.`, a symbol before the sign (`$-2`), bad thousands grouping and
 * magnitudes beyond `Number.MAX_SAFE_INTEGER` cents.
 */
export function parseDecimalToCents(input: string): Cents {
  if (typeof input !== 'string') {
    throw invalidDecimal(input, 'not a string');
  }
  let rest = input.trim();
  let negative = false;
  if (rest.startsWith('-')) {
    negative = true;
    rest = rest.slice(1);
  } else if (rest.startsWith('+')) {
    rest = rest.slice(1);
  }
  if (rest.startsWith('$')) {
    rest = rest.slice(1);
  }
  if (!DECIMAL_BODY.test(rest)) {
    throw invalidDecimal(input, 'expected digits with at most two decimals');
  }
  const dot = rest.indexOf('.');
  const whole = (dot === -1 ? rest : rest.slice(0, dot)).replaceAll(',', '');
  const fraction = dot === -1 ? '' : rest.slice(dot + 1);
  if (whole === '' && fraction === '') {
    throw invalidDecimal(input, 'no digits');
  }

  let magnitude = 0n;
  for (const char of `${whole}${fraction.padEnd(2, '0')}`) {
    magnitude = magnitude * 10n + BigInt(char.charCodeAt(0) - CHAR_CODE_ZERO);
  }
  if (magnitude > MAX_SAFE_BIG) {
    throw invalidDecimal(input, 'exceeds the safe integer range');
  }
  return centsFromBigInt(negative ? -magnitude : magnitude, 'parseDecimalToCents');
}
