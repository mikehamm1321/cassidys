import type { IdGen, Uuid } from '@cassidys/domain';
import { isUuid } from '@cassidys/domain';

/** `unix_ts_ms` used by every `SequenceIdGen` unless told otherwise (2026-11-07T19:00:00.000Z). */
export const DEFAULT_SEQUENCE_TIMESTAMP_MS = Date.UTC(2026, 10, 7, 19, 0, 0, 0);

/** The sequence counter lives in the last 48 bits of `rand_b`. */
const MAX_SEQUENCE = 2 ** 48 - 1;
const MAX_TIMESTAMP_MS = 2 ** 48 - 1;

export interface SequenceIdGenOptions {
  /** Millisecond timestamp written into the first 48 bits of every ID. */
  readonly timestampMs?: number;
  /** First counter value (default 1). */
  readonly start?: number;
}

/**
 * Deterministic `IdGen` for tests.
 *
 * Every ID is UUIDv7-shaped (passes `isUuidV7`): a fixed timestamp prefix,
 * version `7`, `rand_a` = `000`, variant `8`, and a zero-padded counter in the
 * last 12 hex digits, e.g. `01a1b761-c380-7000-8000-000000000001`. IDs are
 * therefore readable in failure output and sort lexicographically in the
 * order they were issued.
 */
export class SequenceIdGen implements IdGen {
  private readonly prefix: string;
  private readonly start: number;
  private counter: number;

  constructor(options: SequenceIdGenOptions = {}) {
    const timestampMs = options.timestampMs ?? DEFAULT_SEQUENCE_TIMESTAMP_MS;
    const start = options.start ?? 1;
    if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > MAX_TIMESTAMP_MS) {
      throw new RangeError(
        `SequenceIdGen: timestampMs out of 48-bit range: ${String(timestampMs)}`,
      );
    }
    if (!Number.isInteger(start) || start < 0 || start > MAX_SEQUENCE) {
      throw new RangeError(`SequenceIdGen: start out of 48-bit range: ${String(start)}`);
    }
    const ts = timestampMs.toString(16).padStart(12, '0');
    this.prefix = `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7000-8000-`;
    this.start = start;
    this.counter = start;
  }

  /** Returns the next ID and consumes it. */
  next(): Uuid {
    const id = this.peek();
    this.counter += 1;
    return id;
  }

  /** Returns the ID that `next()` would return, without consuming it. */
  peek(): Uuid {
    if (this.counter > MAX_SEQUENCE) {
      throw new RangeError('SequenceIdGen exhausted its 48-bit counter');
    }
    return `${this.prefix}${this.counter.toString(16).padStart(12, '0')}` as Uuid;
  }

  /** Rewinds to the first ID, so the same sequence can be replayed. */
  reset(): void {
    this.counter = this.start;
  }
}

/**
 * An `IdGen` that hands out exactly the given IDs, in order, and throws once
 * they are used up. Every entry must be a canonical UUID (any version);
 * invalid entries are rejected up front so a test never sees a bad ID late.
 */
export function fixedIdGen(ids: readonly string[]): IdGen {
  const queue: Uuid[] = ids.map((id, i) => {
    if (!isUuid(id)) {
      throw new TypeError(`fixedIdGen: ids[${i}] is not a canonical UUID: ${JSON.stringify(id)}`);
    }
    return id;
  });
  let index = 0;
  return {
    next(): Uuid {
      const id = queue[index];
      if (id === undefined) {
        throw new Error(`fixedIdGen exhausted after ${queue.length} ID(s)`);
      }
      index += 1;
      return id;
    },
  };
}
