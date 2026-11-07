import { centsToDecimalString, parseDecimalToCents, formatCents, cents } from '@cassidys/domain';

/**
 * Dollars ⇄ cents for text inputs. Parsing is digit-by-digit through
 * `parseDecimalToCents` (never `Number(x) * 100`), so "2.25" is exactly 225.
 */

export type DollarsParse = { ok: true; cents: number } | { ok: false; reason: string };

/** `225` → `"2.25"`. */
export function centsToDollars(amount: number): string {
  return centsToDecimalString(cents(amount));
}

/** `225` → `"$2.25"`. */
export function dollars(amount: number): string {
  return formatCents(cents(amount));
}

/** `"2.25"` → 225. Rejects negatives, blanks and anything with more than two decimals. */
export function dollarsToCents(text: string): DollarsParse {
  if (text.trim() === '') return { ok: false, reason: 'Enter a price, like 12.50' };
  try {
    const value = parseDecimalToCents(text);
    if (value < 0) return { ok: false, reason: 'Prices cannot be negative' };
    return { ok: true, cents: value };
  } catch {
    return { ok: false, reason: 'Enter dollars and cents, like 12.50' };
  }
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
