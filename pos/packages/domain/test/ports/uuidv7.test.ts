import { describe, expect, it } from 'vitest';
import type { Clock, RandomSource } from '../../src/ports/index';
import {
  Uuidv7Generator,
  isUuid,
  isUuidV7,
  systemIdGen,
  uuidv7TimestampMs,
} from '../../src/ports/index';

/** Minimal settable clock for these tests (the real fake lives in @cassidys/testing). */
class StubClock implements Clock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
  nowMs(): number {
    return this.ms;
  }
  nowIso(): string {
    return new Date(this.ms).toISOString();
  }
}

/** Fills every byte with the same value. */
const constantRandom =
  (value: number): RandomSource =>
  (bytes) => {
    bytes.fill(value);
  };

const T0 = Date.UTC(2026, 10, 7, 19, 0, 0, 0); // 2026-11-07T19:00:00.000Z

const V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('Uuidv7Generator', () => {
  it('emits canonical lowercase UUIDs with version 7 and variant 10', () => {
    const gen = new Uuidv7Generator(new StubClock(T0));
    for (let i = 0; i < 100; i++) {
      const id = gen.next();
      expect(id).toMatch(V7_RE);
      expect(id).toHaveLength(36);
      expect(id.charAt(14)).toBe('7');
      expect('89ab').toContain(id.charAt(19));
      expect(isUuidV7(id)).toBe(true);
    }
  });

  it('round-trips the 48-bit millisecond timestamp from the injected clock', () => {
    const samples = [0, 1, 0xffff_ffff, 0x1_0000_0000, T0, 2 ** 48 - 1];
    for (const ms of samples) {
      const gen = new Uuidv7Generator(new StubClock(ms));
      const id = gen.next();
      expect(uuidv7TimestampMs(id)).toBe(ms);
      expect(id.slice(0, 8) + id.slice(9, 13)).toBe(ms.toString(16).padStart(12, '0'));
    }
  });

  it('uses the random source for rand_b and leaves version/variant bits intact', () => {
    const gen = new Uuidv7Generator(new StubClock(T0), constantRandom(0xff));
    const id = gen.next();
    // byte 8: variant 10 + six random bits set -> 0xbf
    expect(id.slice(19, 21)).toBe('bf');
    expect(id.slice(21, 23)).toBe('ff');
    expect(id.slice(24)).toBe('ffffffffffff');
  });

  it('is strictly increasing and unique for 5,000 IDs in the same millisecond', () => {
    const gen = new Uuidv7Generator(new StubClock(T0));
    const ids: string[] = [];
    for (let i = 0; i < 5000; i++) ids.push(gen.next());

    for (let i = 1; i < ids.length; i++) {
      const prev = ids[i - 1] ?? '';
      const cur = ids[i] ?? '';
      expect(cur > prev, `ids[${i}] ${cur} should sort after ${prev}`).toBe(true);
    }
    expect(new Set(ids).size).toBe(ids.length);
    // With a 12-bit counter, 5,000 IDs in one ms need at most two timestamp bumps.
    const lastMs = uuidv7TimestampMs(ids[ids.length - 1] ?? '');
    expect(lastMs).toBeGreaterThanOrEqual(T0);
    expect(lastMs).toBeLessThanOrEqual(T0 + 2);
  });

  it('increments the 12-bit rand_a counter per call within one millisecond', () => {
    // All-0xff random -> counter seed is 0x7ff (top bit of the 12 bits is kept clear).
    const gen = new Uuidv7Generator(new StubClock(T0), constantRandom(0xff));
    const counterOf = (id: string): number => Number.parseInt(id.slice(15, 18), 16);
    const first = gen.next();
    expect(counterOf(first)).toBe(0x7ff);
    expect(counterOf(gen.next())).toBe(0x800);
    expect(counterOf(gen.next())).toBe(0x801);
  });

  it('bumps the timestamp by one millisecond and reseeds when the counter overflows', () => {
    const gen = new Uuidv7Generator(new StubClock(T0), constantRandom(0xff));
    const counterOf = (id: string): number => Number.parseInt(id.slice(15, 18), 16);

    let id = gen.next();
    let calls = 1;
    expect(uuidv7TimestampMs(id)).toBe(T0);
    while (counterOf(id) < 0xfff) {
      id = gen.next();
      calls += 1;
    }
    expect(uuidv7TimestampMs(id)).toBe(T0);
    expect(calls).toBe(0xfff - 0x7ff + 1);

    const overflowed = gen.next();
    expect(uuidv7TimestampMs(overflowed)).toBe(T0 + 1);
    expect(counterOf(overflowed)).toBe(0x7ff); // reseeded
    expect(overflowed > id).toBe(true);

    // Once the real clock catches up past the bumped timestamp, it is used again.
    const clock = new StubClock(T0 + 5);
    const gen2 = new Uuidv7Generator(clock, constantRandom(0xff));
    expect(uuidv7TimestampMs(gen2.next())).toBe(T0 + 5);
  });

  it('never emits a smaller timestamp when the clock goes backwards', () => {
    const clock = new StubClock(T0);
    const gen = new Uuidv7Generator(clock);
    const a = gen.next();
    clock.ms = T0 - 60_000; // clock stepped back a minute
    const b = gen.next();
    const c = gen.next();
    expect(uuidv7TimestampMs(b)).toBe(T0);
    expect(uuidv7TimestampMs(c)).toBe(T0);
    expect(b > a).toBe(true);
    expect(c > b).toBe(true);

    clock.ms = T0 + 1; // clock moves forward again
    const d = gen.next();
    expect(uuidv7TimestampMs(d)).toBe(T0 + 1);
    expect(d > c).toBe(true);
  });

  it('advances with the clock and keeps ordering across milliseconds', () => {
    const clock = new StubClock(T0);
    const gen = new Uuidv7Generator(clock);
    let prev = gen.next();
    for (let i = 1; i <= 50; i++) {
      clock.ms = T0 + i * 7;
      const cur = gen.next();
      expect(uuidv7TimestampMs(cur)).toBe(T0 + i * 7);
      expect(cur > prev).toBe(true);
      prev = cur;
    }
  });

  it('separate instances do not share state', () => {
    const a = new Uuidv7Generator(new StubClock(T0), constantRandom(0));
    const b = new Uuidv7Generator(new StubClock(T0), constantRandom(0));
    expect(a.next()).toBe(b.next());
  });

  it('throws when the 48-bit timestamp would overflow', () => {
    const gen = new Uuidv7Generator(new StubClock(2 ** 48));
    expect(() => gen.next()).toThrow(RangeError);
  });

  it('systemIdGen produces valid, increasing v7 IDs with a current timestamp', () => {
    const before = Date.now();
    const a = systemIdGen.next();
    const b = systemIdGen.next();
    const after = Date.now();
    expect(isUuidV7(a)).toBe(true);
    expect(isUuidV7(b)).toBe(true);
    expect(b > a).toBe(true);
    expect(uuidv7TimestampMs(a)).toBeGreaterThanOrEqual(before);
    expect(uuidv7TimestampMs(a)).toBeLessThanOrEqual(after);
  });
});

describe('isUuid / isUuidV7', () => {
  const v7 = '0199e3a6-9d40-7abc-9def-0123456789ab';
  const v4 = '3b241101-e2bb-4255-8caf-4136c566a962';
  const v1 = 'c232ab00-9414-11ec-b3c8-9f6bdeced846';

  it('accepts canonical lowercase UUIDs of any version', () => {
    expect(isUuid(v7)).toBe(true);
    expect(isUuid(v4)).toBe(true);
    expect(isUuid(v1)).toBe(true);
    expect(isUuid('00000000-0000-8000-8000-000000000000')).toBe(true);
  });

  it('distinguishes version 7 from other versions', () => {
    expect(isUuidV7(v7)).toBe(true);
    expect(isUuidV7(v4)).toBe(false);
    expect(isUuidV7(v1)).toBe(false);
  });

  it('rejects non-canonical and non-string input', () => {
    const bad: unknown[] = [
      v7.toUpperCase(), // uppercase
      '0199E3A6-9d40-7abc-9def-0123456789ab', // mixed case
      v7.slice(0, 35), // too short
      `${v7}0`, // too long
      v7.replace(/-/g, ''), // no hyphens
      `{${v7}}`, // braces
      `urn:uuid:${v7}`, // URN form
      '0199e3a6-9d40-7abc-cdef-0123456789ab', // bad variant (c)
      '0199e3a6-9d40-7abc-7def-0123456789ab', // bad variant (7)
      '0199e3a6-9d40-0abc-9def-0123456789ab', // version 0
      '0199e3a6-9d40-9abc-9def-0123456789ab', // version 9
      '00000000-0000-0000-0000-000000000000', // nil UUID
      'ffffffff-ffff-ffff-ffff-ffffffffffff', // max UUID
      '0199e3a6-9d40-7abc-9def-0123456789ag', // non-hex
      ` ${v7}`, // leading whitespace
      `${v7}\n`, // trailing newline
      '',
      null,
      undefined,
      42,
      {},
      [v7],
    ];
    for (const value of bad) {
      expect(isUuid(value), String(value)).toBe(false);
      expect(isUuidV7(value), String(value)).toBe(false);
    }
  });

  it('narrows the type to Uuid', () => {
    const value: unknown = v7;
    if (isUuid(value)) {
      const typed: string = value; // Uuid is assignable to string
      expect(typed).toBe(v7);
    } else {
      expect.unreachable();
    }
  });
});
