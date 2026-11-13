/**
 * CSV for report exports (M9-T07): RFC 4180 rows ending in CRLF, opened by Excel, Google
 * Sheets and an accountant's tools. Money is written as plain dollars from integer cents
 * (no $, no thousands commas), so a spreadsheet reads it as a number.
 *
 * Text cells that would start a spreadsheet formula (=, +, @, a tab or carriage return,
 * or - unless the whole cell is a plain negative number such as -3.00) get a leading
 * apostrophe: an item name or discount label typed by staff must never run as a formula on
 * the owner's computer. "-1+1" starts like a number but a spreadsheet would work it out.
 */
export type CsvCell = string | number;

const FORMULA_START = /^[=+@\t\r]/;
/** A minus that is only a negative number: -3, -3.00, -.5, -1. (nothing after it). */
const NEGATIVE_NUMBER = /^-(?:\d+\.?\d*|\.\d+)$/;

function cell(value: CsvCell): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error(`CSV cell is not a finite number: ${String(value)}`);
    return String(value);
  }
  const risky =
    FORMULA_START.test(value) || (value.startsWith('-') && !NEGATIVE_NUMBER.test(value));
  const safe = risky ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Rows to CSV text, every row ending in CRLF. */
export function toCsv(rows: readonly (readonly CsvCell[])[]): string {
  return rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('');
}

function twoDecimals(integer: number, what: string): string {
  if (!Number.isSafeInteger(integer))
    throw new Error(`${what} must be a whole number: ${String(integer)}`);
  const digits = String(Math.abs(integer)).padStart(3, '0');
  return `${integer < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** 10287 → "102.87", -300 → "-3.00". */
export function csvDollars(cents: number): string {
  return twoDecimals(cents, 'Cents');
}

/** Basis points as a percent: 8811 → "88.11". */
export function csvPercent(bps: number): string {
  return twoDecimals(bps, 'Basis points');
}
