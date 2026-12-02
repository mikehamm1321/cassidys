/**
 * Clock port.
 *
 * All domain, pricing and printing code receives a `Clock` instead of reading
 * the wall clock itself (BLUEPRINT §7.1: pure packages inject a clock). That
 * keeps promised times, shifts, business-day rollover and end-of-day logic
 * deterministic and testable with a fake clock (`@cassidys/testing`).
 *
 * The only place `Date.now()` / `new Date()` is called in production code is
 * `./system.ts` (`SystemClock`). Everything else takes a `Clock` parameter.
 */
export interface Clock {
  /** Current instant as a `Date`. A fresh object on every call. */
  now(): Date;
  /** Current instant as integer milliseconds since the Unix epoch (UTC). */
  nowMs(): number;
  /**
   * Current instant as a UTC ISO-8601 string with millisecond precision,
   * e.g. `2026-11-07T19:00:00.000Z` (the `Date#toISOString()` form).
   */
  nowIso(): string;
}
