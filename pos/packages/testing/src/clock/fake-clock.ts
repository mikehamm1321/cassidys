import type { Clock } from '@cassidys/domain';

/**
 * Default instant for fakes: Saturday 2026-11-07 19:00 UTC, i.e. a Friday/
 * Saturday dinner rush in US time zones. Tests that care about the exact
 * moment should pass their own start time.
 */
export const DEFAULT_FAKE_TIME = '2026-11-07T19:00:00.000Z';

/**
 * A `Clock` that only moves when a test tells it to.
 *
 * Use it for promised times, shifts, business-day rollover and end-of-day
 * logic (pos-testing skill: "a fake clock for promised times, shifts and
 * end-of-day"). All mutators return `this` so they chain.
 */
export class FakeClock implements Clock {
  private ms: number;

  /** @param start ISO-8601 string (or `Date`) the clock begins at. */
  constructor(start: string | Date = DEFAULT_FAKE_TIME) {
    this.ms = toEpochMs(start);
  }

  now(): Date {
    return new Date(this.ms);
  }

  nowMs(): number {
    return this.ms;
  }

  nowIso(): string {
    return new Date(this.ms).toISOString();
  }

  /** Moves the clock forward by `ms` milliseconds (a non-negative integer). */
  advance(ms: number): this {
    if (!Number.isInteger(ms) || ms < 0) {
      throw new RangeError(`FakeClock.advance expects a non-negative integer, got ${String(ms)}`);
    }
    this.ms += ms;
    return this;
  }

  /** Moves the clock forward by `seconds` (may be fractional down to 1 ms). */
  advanceSeconds(seconds: number): this {
    return this.advance(toIntegerMs(seconds * 1_000, 'advanceSeconds'));
  }

  /** Moves the clock forward by `minutes` (may be fractional down to 1 ms). */
  advanceMinutes(minutes: number): this {
    return this.advance(toIntegerMs(minutes * 60_000, 'advanceMinutes'));
  }

  /** Jumps to an absolute instant; the only way to move the clock backwards. */
  set(dateOrIso: string | Date): this {
    this.ms = toEpochMs(dateOrIso);
    return this;
  }

  /** Moves the clock forward by exactly one millisecond. */
  tick(): this {
    this.ms += 1;
    return this;
  }
}

/** Creates a `FakeClock`, by default frozen at `DEFAULT_FAKE_TIME`. */
export function fakeClock(iso?: string | Date): FakeClock {
  return iso === undefined ? new FakeClock() : new FakeClock(iso);
}

function toEpochMs(value: string | Date): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new RangeError(`FakeClock: invalid date ${JSON.stringify(value)}`);
  }
  return ms;
}

function toIntegerMs(ms: number, method: string): number {
  // Tolerate float noise from the multiplication (e.g. 0.1 * 60_000).
  const rounded = Math.round(ms);
  if (!Number.isFinite(ms) || Math.abs(ms - rounded) > 1e-6) {
    throw new RangeError(`FakeClock.${method}: ${String(ms)} ms is not a whole millisecond`);
  }
  return rounded;
}
