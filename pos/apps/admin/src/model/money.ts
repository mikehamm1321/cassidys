import { centsToDecimalString, parseDecimalToCents, formatCents, cents } from '@cassidys/domain';

/**
 * Dollars ⇄ cents for text inputs: the one way the back office reads and writes amounts.
 * Parsing is digit-by-digit through `parseDecimalToCents` (never `Number(x) * 100`), so
 * "2.25" is exactly 225. Display goes through `formatCents`.
 */

export type DollarsParse = { ok: true; cents: number } | { ok: false; reason: string };

/** What one amount field accepts. */
export interface MoneyRules {
  /** An empty field is an error (default). When false, empty reads as "no amount". */
  required?: boolean;
  /** Minus amounts are allowed (a correction, an adjustment). Default false. */
  allowNegative?: boolean;
  /** The largest amount the field takes, in cents. */
  maxCents?: number;
}

export type MoneyParse = { ok: true; cents: number | undefined } | { ok: false; reason: string };

export const MONEY_MESSAGES = {
  empty: 'Enter an amount, like 12.50',
  format: 'Enter dollars and cents, like 12.50',
  decimals: 'Use at most two digits after the point, like 12.50',
  negative: 'The amount cannot be negative',
} as const;

/** "Must be at most $1,000.00". */
export function overMaxMessage(maxCents: number): string {
  return `Must be at most ${dollars(maxCents)}`;
}

/**
 * Reads "12", "12.5", "12.50", "$12.50", "1,204.50" and ".5", with spaces around.
 * Refuses letters (including "1,2O4.50" with a letter O), exponents ("1e3"), digits other
 * than 0 to 9 (full-width "００１"), a trailing point ("5."), more than two decimals, a
 * minus unless `allowNegative`, and anything over `maxCents`.
 */
export function parseMoney(text: string, rules: MoneyRules = {}): MoneyParse {
  const { required = true, allowNegative = false, maxCents } = rules;
  const trimmed = text.trim();
  if (trimmed === '') {
    return required ? { ok: false, reason: MONEY_MESSAGES.empty } : { ok: true, cents: undefined };
  }
  let value: number;
  try {
    value = parseDecimalToCents(trimmed);
  } catch {
    // A plain amount with three or more decimals gets the message that says what is wrong.
    if (/^[-+]?\$?[\d,]*\.\d{3,}$/.test(trimmed))
      return { ok: false, reason: MONEY_MESSAGES.decimals };
    return { ok: false, reason: MONEY_MESSAGES.format };
  }
  // "-0" is still a minus typed into a field that takes none.
  if (!allowNegative && (value < 0 || trimmed.startsWith('-'))) {
    return { ok: false, reason: MONEY_MESSAGES.negative };
  }
  if (maxCents !== undefined && Math.abs(value) > maxCents) {
    return { ok: false, reason: overMaxMessage(maxCents) };
  }
  return { ok: true, cents: value };
}

/** `225` → `"2.25"`. */
export function centsToDollars(amount: number): string {
  return centsToDecimalString(cents(amount));
}

/** `225` → `"$2.25"`, `123456` → `"$1,234.56"`. */
export function dollars(amount: number): string {
  return formatCents(cents(amount));
}

/** `"2.25"` → 225: a required, non-negative amount (`parseMoney` with the defaults). */
export function dollarsToCents(text: string): DollarsParse {
  const parsed = parseMoney(text);
  if (!parsed.ok) return parsed;
  // Required, so an amount is always there.
  return { ok: true, cents: parsed.cents ?? 0 };
}

/** Basis points as a percentage string: 825 → "8.25%", 1000 → "10%". */
export function bpsToPercent(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const frac = bps % 100;
  if (frac === 0) return `${whole}%`;
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}%`;
}

/** `"8.25"` → 825 basis points, exact. */
export function percentToBps(
  text: string,
): { ok: true; bps: number } | { ok: false; reason: string } {
  const trimmed = text.trim().replace(/%$/, '');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, reason: 'Enter a percentage like 8.25' };
  }
  const [wholePart = '0', fracPart = ''] = trimmed.split('.');
  const bps = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  if (bps > 100_000) return { ok: false, reason: 'Too large' };
  return { ok: true, bps };
}
