/**
 * ID generator port.
 *
 * All entity IDs are UUIDv7 generated on the originating device (BLUEPRINT
 * §8.2): time-ordered, offline-safe. Pure packages never call
 * `crypto.randomUUID()` themselves; they receive an `IdGen` (BLUEPRINT §7.1).
 * The production implementation lives in `./system.ts`; deterministic fakes
 * live in `@cassidys/testing`.
 */

/** A canonical, lowercase RFC 9562 UUID string (branded). */
export type Uuid = string & { readonly __brand: 'Uuid' };

/**
 * Canonical textual form (RFC 4122 / RFC 9562 §4): 8-4-4-4-12 lowercase hex,
 * version nibble 1-8, variant bits `10` (third group starts with 8, 9, a or b).
 * Uppercase, braces, URNs, the nil UUID and the max UUID are rejected.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Position of the version nibble in the canonical string. */
const VERSION_INDEX = 14;

/** True when `x` is a canonical lowercase UUID string of any version (1-8). */
export function isUuid(x: unknown): x is Uuid {
  return typeof x === 'string' && UUID_RE.test(x);
}

/** True when `x` is a canonical lowercase UUID string with version 7. */
export function isUuidV7(x: unknown): boolean {
  return isUuid(x) && x.charAt(VERSION_INDEX) === '7';
}

/** Source of new entity IDs. Implementations must never return the same ID twice. */
export interface IdGen {
  next(): Uuid;
}
