import { describe, expect, it } from 'vitest';
import { comboWindowAt } from '../src/index';

/**
 * Wave 21 (review): the moment a lunch special's days and hours are judged at.
 * (a) an order for later: its scheduled time; (b) else its start time, only while it is still
 * the same shop business date (04:00 cut-off); (c) else now. Watsonville is UTC-8 in winter.
 */
const TZ = 'America/Los_Angeles';
const at = (now: string, started?: string, scheduled?: string) =>
  comboWindowAt({
    now: new Date(now),
    ...(started === undefined ? {} : { startedAt: started }),
    ...(scheduled === undefined ? {} : { scheduledAt: scheduled }),
    timeZone: TZ,
    cutoff: '04:00',
  });

describe('comboWindowAt', () => {
  it('started Friday 15:58, sent 16:01: the start time', () => {
    expect(at('2026-11-21T00:01:00Z', '2026-11-20T23:58:00Z')).toBe('2026-11-20T23:58:00Z');
  });

  it('the same order repriced Saturday 19:00: now (another business date)', () => {
    expect(at('2026-11-22T03:00:00Z', '2026-11-20T23:58:00Z')).toBe('2026-11-22T03:00:00.000Z');
  });

  it('after midnight but before 04:00 is still the same business date', () => {
    expect(at('2026-11-21T11:59:00Z', '2026-11-20T23:58:00Z')).toBe('2026-11-20T23:58:00Z');
    expect(at('2026-11-21T12:00:00Z', '2026-11-20T23:58:00Z')).toBe('2026-11-21T12:00:00.000Z');
  });

  it('an order for later is judged at its scheduled time, whenever it was taken', () => {
    // Monday noon for Saturday dinner: Saturday 18:00.
    expect(at('2026-11-16T20:00:00Z', '2026-11-16T20:00:00Z', '2026-11-22T02:00:00Z')).toBe(
      '2026-11-22T02:00:00Z',
    );
    // Monday 18:00 for Tuesday noon: Tuesday 12:00.
    expect(at('2026-11-17T02:00:00Z', '2026-11-17T02:00:00Z', '2026-11-17T20:00:00Z')).toBe(
      '2026-11-17T20:00:00Z',
    );
  });

  it('no start time (a draft the hub has not seen): now', () => {
    expect(at('2026-11-16T20:00:00Z')).toBe('2026-11-16T20:00:00.000Z');
  });

  it('across the autumn clock change (2026-11-01): business dates in shop time', () => {
    // Saturday Oct 31 15:58 PDT (22:58Z); Sunday Nov 1 03:59 PST (11:59Z) is still Oct 31.
    expect(at('2026-11-01T11:59:00Z', '2026-10-31T22:58:00Z')).toBe('2026-10-31T22:58:00Z');
    // 04:00 PST (12:00Z) is Nov 1: now.
    expect(at('2026-11-01T12:00:00Z', '2026-10-31T22:58:00Z')).toBe('2026-11-01T12:00:00.000Z');
  });
});
