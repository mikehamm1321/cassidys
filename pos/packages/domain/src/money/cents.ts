/**
 * Integer-cents money primitives.
 *
 * Every amount in Cassidy's POS is an integer number of cents carried in a JS
 * `number` that is a safe integer (BLUEPRINT §4 principle 3, §10.2 rule 1).
 * The `Cents` brand keeps unvalidated numbers out of money code at the type
 * level; `cents()` is the sanctioned way to create one from a raw number, and
 * every arithmetic result is re-validated so a result past
 * `Number.MAX_SAFE_INTEGER` throws `OVERFLOW` instead of silently losing
 * precision.
 *
 * Why plain `+`, `-` and `*` are safe here: for safe-integer operands IEEE
 * doubles give the exact result whenever the true result is itself a safe
 * integer, and any true result outside that range lands outside it too (the
 * rounding is monotonic), so the post-check catches every overflow. Anything
 * that divides (rounding, allocation) uses BigInt instead; see rounding.ts.
 */

/** An amount in whole cents. Only `cents()`/`centsFromBigInt()` mint these. */
export type Cents = number & { readonly __brand: 'Cents' };

export type MoneyErrorCode =
  | 'NOT_INTEGER_CENTS'
  | 'INVALID_QUANTITY'
  | 'OVERFLOW'
  | 'INVALID_RATE'
  | 'INVALID_SPLIT'
  | 'INVALID_DECIMAL';

export class MoneyError extends Error {
  readonly code: MoneyErrorCode;
  // `declare` so the property is absent (not `undefined`) when no details are given.
  declare readonly details?: Record<string, unknown>;

  constructor(code: MoneyErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);

/** Renders any value for an error message without template-literal type fuss. */
export function show(value: unknown): string {
  return String(value);
}

export const ZERO: Cents = 0 as Cents;

/** True when `x` is a number that is a safe integer (and therefore valid cents). */
export function isCents(x: unknown): x is Cents {
  return typeof x === 'number' && Number.isSafeInteger(x);
}

/** Normalises `-0` to `0` so formatting and equality never see a signed zero. */
function brand(n: number): Cents {
  return (n === 0 ? 0 : n) as Cents;
}

/** Validates a raw number as integer cents. Throws `NOT_INTEGER_CENTS`. */
export function cents(n: number): Cents {
  if (!Number.isSafeInteger(n)) {
    throw new MoneyError(
      'NOT_INTEGER_CENTS',
      `Expected an integer number of cents, got ${show(n)}`,
      { value: n },
    );
  }
  return brand(n);
}

/** Runtime guard for inputs typed as `Cents` that may come from untyped callers. */
export function assertCents(x: unknown, label = 'amount'): asserts x is Cents {
  if (!isCents(x)) {
    throw new MoneyError(
      'NOT_INTEGER_CENTS',
      `${label} must be an integer number of cents, got ${show(x)}`,
      { [label]: x },
    );
  }
}

/** Converts an exact BigInt result back to `Cents`, throwing `OVERFLOW` out of range. */
export function centsFromBigInt(value: bigint, operation = 'conversion'): Cents {
  if (value > MAX_SAFE_BIG || value < MIN_SAFE_BIG) {
    throw new MoneyError('OVERFLOW', `${operation} exceeds the safe integer range`, {
      operation,
      value: show(value),
    });
  }
  return brand(Number(value));
}

export function toBigInt(a: Cents): bigint {
  assertCents(a);
  return BigInt(a);
}

/** Widens a validated `Cents` back to a plain number for low-level arithmetic. */
function unbrand(a: Cents): number {
  return a;
}

/** `|a|` as a plain number (not re-branded), for formatting and splitting. */
export function magnitude(a: Cents): number {
  assertCents(a);
  return a < 0 ? -unbrand(a) : a;
}

function checked(result: number, operation: string, details: Record<string, unknown>): Cents {
  if (!Number.isSafeInteger(result)) {
    throw new MoneyError('OVERFLOW', `${operation} exceeds the safe integer range`, {
      operation,
      ...details,
    });
  }
  return brand(result);
}

export function add(a: Cents, b: Cents): Cents {
  assertCents(a, 'a');
  assertCents(b, 'b');
  return checked(a + b, 'add', { a, b });
}

export function subtract(a: Cents, b: Cents): Cents {
  assertCents(a, 'a');
  assertCents(b, 'b');
  return checked(a - b, 'subtract', { a, b });
}

/** Sum of a list; the empty list sums to `ZERO`. */
export function sum(list: readonly Cents[]): Cents {
  let total: Cents = ZERO;
  for (const item of list) {
    total = add(total, item);
  }
  return total;
}

export function negate(a: Cents): Cents {
  assertCents(a);
  return brand(-unbrand(a));
}

/**
 * Line extension: unit amount × quantity. Quantity must be a non-negative safe
 * integer (fractional quantities are not a thing in this POS; use portions).
 */
export function multiplyByQuantity(a: Cents, qty: number): Cents {
  assertCents(a);
  if (!Number.isSafeInteger(qty) || qty < 0) {
    throw new MoneyError(
      'INVALID_QUANTITY',
      `Quantity must be a non-negative integer, got ${show(qty)}`,
      { quantity: qty },
    );
  }
  return checked(a * qty, 'multiplyByQuantity', { a, quantity: qty });
}

export function compare(a: Cents, b: Cents): -1 | 0 | 1 {
  assertCents(a, 'a');
  assertCents(b, 'b');
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function min(a: Cents, b: Cents): Cents {
  return compare(a, b) <= 0 ? a : b;
}

export function max(a: Cents, b: Cents): Cents {
  return compare(a, b) >= 0 ? a : b;
}

export function abs(a: Cents): Cents {
  return brand(magnitude(a));
}
