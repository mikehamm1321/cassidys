import { describe, expect, it } from 'vitest';
import { DEFAULT_FAKE_TIME, FakeClock, fakeClock } from '../src/clock/index';

const DEFAULT_MS = Date.UTC(2026, 10, 7, 19, 0, 0, 0);

describe('FakeClock', () => {
  it('starts at the default instant', () => {
    const clock = new FakeClock();
    expect(DEFAULT_FAKE_TIME).toBe('2026-11-07T19:00:00.000Z');
    expect(clock.nowMs()).toBe(DEFAULT_MS);
    expect(clock.nowIso()).toBe(DEFAULT_FAKE_TIME);
    expect(clock.now().getTime()).toBe(DEFAULT_MS);
  });

  it('can be constructed from an ISO string or a Date', () => {
    expect(new FakeClock('2026-01-02T03:04:05.678Z').nowIso()).toBe('2026-01-02T03:04:05.678Z');
    expect(new FakeClock(new Date(123_456)).nowMs()).toBe(123_456);
    // Offsets are normalised to UTC.
    expect(new FakeClock('2026-01-02T03:04:05.678-05:00').nowIso()).toBe(
      '2026-01-02T08:04:05.678Z',
    );
  });

  it('rejects invalid dates', () => {
    expect(() => new FakeClock('not a date')).toThrow(RangeError);
    expect(() => new FakeClock(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => new FakeClock().set('')).toThrow(RangeError);
  });

  it('does not move on its own', () => {
    const clock = new FakeClock();
    const a = clock.nowMs();
    for (let i = 0; i < 1000; i++) clock.now();
    expect(clock.nowMs()).toBe(a);
  });

  it('now() returns a fresh Date each call', () => {
    const clock = new FakeClock();
    const a = clock.now();
    a.setFullYear(1999);
    expect(clock.now().getUTCFullYear()).toBe(2026);
  });

  it('advance / advanceSeconds / advanceMinutes / tick move forward and chain', () => {
    const clock = new FakeClock();
    expect(clock.advance(250).nowMs()).toBe(DEFAULT_MS + 250);
    expect(clock.advanceSeconds(2).nowMs()).toBe(DEFAULT_MS + 2_250);
    expect(clock.advanceMinutes(3).nowMs()).toBe(DEFAULT_MS + 182_250);
    expect(clock.tick().nowMs()).toBe(DEFAULT_MS + 182_251);
    expect(clock.advance(0).nowMs()).toBe(DEFAULT_MS + 182_251);
    expect(clock.nowIso()).toBe('2026-11-07T19:03:02.251Z');
  });

  it('accepts fractional seconds and minutes that land on whole milliseconds', () => {
    const clock = new FakeClock();
    clock.advanceSeconds(1.5);
    expect(clock.nowMs()).toBe(DEFAULT_MS + 1_500);
    clock.advanceMinutes(0.1);
    expect(clock.nowMs()).toBe(DEFAULT_MS + 7_500);
  });

  it('rejects backwards, fractional-ms and non-finite advances', () => {
    const clock = new FakeClock();
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(1.5)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(() => clock.advance(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => clock.advanceSeconds(0.0001)).toThrow(RangeError);
    expect(() => clock.advanceMinutes(-1)).toThrow(RangeError);
    expect(clock.nowMs()).toBe(DEFAULT_MS);
  });

  it('set() jumps to an absolute time, including backwards', () => {
    const clock = new FakeClock();
    clock.set('2026-11-08T04:00:00.000Z');
    expect(clock.nowIso()).toBe('2026-11-08T04:00:00.000Z');
    clock.set(new Date(DEFAULT_MS - 1));
    expect(clock.nowMs()).toBe(DEFAULT_MS - 1);
    expect(clock.set('2026-11-07T19:00:00.000Z').tick().nowMs()).toBe(DEFAULT_MS + 1);
  });

  it('fakeClock() factory mirrors the constructor', () => {
    expect(fakeClock().nowIso()).toBe(DEFAULT_FAKE_TIME);
    expect(fakeClock('2027-01-01T00:00:00.000Z').nowIso()).toBe('2027-01-01T00:00:00.000Z');
    expect(fakeClock(new Date(0)).nowMs()).toBe(0);
    expect(fakeClock()).toBeInstanceOf(FakeClock);
  });
});
