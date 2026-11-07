/**
 * Production implementations of the `Clock` and `IdGen` ports.
 *
 * THIS FILE IS THE ONLY PLACE IN `packages/domain` THAT MAY USE `Date.now()`,
 * `new Date()` WITHOUT ARGUMENTS, OR `globalThis.crypto`. The dependency lint
 * rule (BLUEPRINT §7.1, M1-T05) exempts `src/ports/system.ts` and nothing
 * else. Every other module receives a `Clock` / `IdGen` as a parameter.
 */
import type { Clock } from './clock';
import type { IdGen, Uuid } from './id-gen';

/** Wall-clock `Clock` backed by the JavaScript `Date` built-in. */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date().toISOString();
  }
}

/** Fills `bytes` with cryptographically random values. */
export type RandomSource = (bytes: Uint8Array<ArrayBuffer>) => void;

/** Default random source: Web Crypto, available in Node 20+ and browsers. */
export const cryptoRandomSource: RandomSource = (bytes) => {
  globalThis.crypto.getRandomValues(bytes);
};

/** Largest value of the 48-bit `unix_ts_ms` field. */
const MAX_TIMESTAMP_MS = 2 ** 48 - 1;
/** Largest value of the 12-bit `rand_a` field, used here as a counter. */
const MAX_COUNTER = 0xfff;
/**
 * The counter is seeded with 11 random bits (top bit clear) each new
 * millisecond, so at least 2048 IDs fit in one millisecond before the
 * timestamp has to be bumped (RFC 9562 §6.2, method 1).
 */
const COUNTER_SEED_MASK = 0x7ff;

const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

/**
 * RFC 9562 UUIDv7 generator, implemented by hand (no dependencies).
 *
 * Layout (128 bits, big-endian):
 * - bits 0-47   `unix_ts_ms`: Unix time in milliseconds
 * - bits 48-51  `ver` = 0b0111
 * - bits 52-63  `rand_a`: 12-bit monotonic counter (see below)
 * - bits 64-65  `var` = 0b10
 * - bits 66-127 `rand_b`: 62 random bits, fresh on every call
 *
 * Monotonicity within one generator instance: when several IDs are requested
 * in the same millisecond the counter is incremented per call; when it would
 * overflow the timestamp is bumped by one millisecond and the counter is
 * reseeded. A generator never emits a timestamp smaller than the last one it
 * used, so a wall clock that steps backwards cannot break the ordering.
 * Successive IDs from one instance therefore sort lexicographically in
 * creation order. Different instances (or devices) are only ordered to the
 * millisecond, which is what BLUEPRINT §8.2 asks for.
 */
export class Uuidv7Generator implements IdGen {
  private readonly clock: Clock;
  private readonly random: RandomSource;
  private readonly bytes = new Uint8Array(16);
  private lastMs = -1;
  private counter = 0;

  constructor(clock: Clock = systemClock, random: RandomSource = cryptoRandomSource) {
    this.clock = clock;
    this.random = random;
  }

  next(): Uuid {
    const b = this.bytes;
    // Fresh entropy for rand_b (bytes 8-15) and for the counter seed (bytes 6-7).
    this.random(b);

    const nowMs = this.clock.nowMs();
    if (nowMs > this.lastMs) {
      this.lastMs = nowMs;
      this.counter = (((b[6] ?? 0) << 8) | (b[7] ?? 0)) & COUNTER_SEED_MASK;
    } else {
      // Same millisecond as before, or the clock went backwards: keep the last
      // timestamp and count up.
      this.counter += 1;
      if (this.counter > MAX_COUNTER) {
        this.lastMs += 1;
        this.counter = (((b[6] ?? 0) << 8) | (b[7] ?? 0)) & COUNTER_SEED_MASK;
      }
    }
    if (this.lastMs > MAX_TIMESTAMP_MS) {
      throw new RangeError('UUIDv7 timestamp overflow (year 10889)');
    }

    // unix_ts_ms, 48 bits big-endian. Split into a 16-bit high part and a
    // 32-bit low part because bitwise operators only handle 32 bits.
    const hi = Math.floor(this.lastMs / 2 ** 32);
    const lo = this.lastMs % 2 ** 32;
    b[0] = (hi >>> 8) & 0xff;
    b[1] = hi & 0xff;
    b[2] = (lo >>> 24) & 0xff;
    b[3] = (lo >>> 16) & 0xff;
    b[4] = (lo >>> 8) & 0xff;
    b[5] = lo & 0xff;
    // ver (0111) + rand_a high nibble; rand_a low byte.
    b[6] = 0x70 | ((this.counter >>> 8) & 0x0f);
    b[7] = this.counter & 0xff;
    // var (10) + top 6 random bits of rand_b.
    b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;

    return formatUuid(b);
  }
}

function formatUuid(b: Uint8Array): Uuid {
  let s = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) s += '-';
    s += HEX[b[i] ?? 0] ?? '00';
  }
  return s as Uuid;
}

/**
 * Extracts the 48-bit `unix_ts_ms` field from a canonical UUIDv7 string.
 * Does not validate the input; pass only values accepted by `isUuidV7`.
 */
export function uuidv7TimestampMs(id: string): number {
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}

/** Shared wall clock for production wiring. */
export const systemClock: Clock = new SystemClock();

/** Shared UUIDv7 generator for production wiring (one per process). */
export const systemIdGen: IdGen = new Uuidv7Generator(systemClock);
