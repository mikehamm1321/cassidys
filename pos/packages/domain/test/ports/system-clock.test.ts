import { describe, expect, it } from 'vitest';
import { SystemClock, systemClock } from '../../src/ports/index';

const ISO_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('SystemClock', () => {
  it('nowMs tracks Date.now()', () => {
    const clock = new SystemClock();
    const before = Date.now();
    const ms = clock.nowMs();
    const after = Date.now();
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(after);
  });

  it('now() returns a fresh Date close to nowMs', () => {
    const clock = new SystemClock();
    const a = clock.now();
    const b = clock.now();
    expect(a).not.toBe(b);
    expect(Math.abs(a.getTime() - clock.nowMs())).toBeLessThan(1_000);
  });

  it('nowIso is UTC ISO-8601 with milliseconds and parses back to nowMs within tolerance', () => {
    const clock = new SystemClock();
    const iso = clock.nowIso();
    const ms = clock.nowMs();
    expect(iso).toMatch(ISO_MS_RE);
    expect(Math.abs(Date.parse(iso) - ms)).toBeLessThan(1_000);
  });

  it('exports a shared singleton', () => {
    expect(systemClock).toBeInstanceOf(SystemClock);
    expect(systemClock.nowMs()).toBeGreaterThan(Date.UTC(2026, 0, 1));
  });
});
