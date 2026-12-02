import { describe, expect, it } from 'vitest';
import { datetimeLocalToIso, nowAsDatetimeLocal } from '../src/orderType/localIso';

/**
 * Audit A5-02: a future order's time is the shop's wall clock, read in the shop's zone
 * (not the terminal's), and a time the clocks skip is refused instead of moved.
 * Expected values worked out by hand: in 2027 Los Angeles springs forward on Sunday
 * March 14 (02:00 PST → 03:00 PDT) and falls back on Sunday November 7 (02:00 PDT →
 * 01:00 PST); Berlin falls back on Sunday October 31 (03:00 CEST → 02:00 CET).
 */
const LA = 'America/Los_Angeles';

describe('datetimeLocalToIso in the shop zone', () => {
  it('an ordinary winter evening in Los Angeles is -08:00', () => {
    expect(datetimeLocalToIso('2026-11-20T17:30', LA)).toEqual({
      ok: true,
      iso: '2026-11-20T17:30:00-08:00',
      repeated: false,
    });
  });

  it('just after the spring change is daylight time, -07:00', () => {
    expect(datetimeLocalToIso('2027-03-14T03:30', LA)).toEqual({
      ok: true,
      iso: '2027-03-14T03:30:00-07:00',
      repeated: false,
    });
  });

  it('refuses a time in the spring-forward gap instead of moving it an hour', () => {
    expect(datetimeLocalToIso('2027-03-14T02:30', LA)).toEqual({ ok: false, reason: 'gap' });
    expect(datetimeLocalToIso('2027-03-14T02:00', LA)).toEqual({ ok: false, reason: 'gap' });
  });

  it('in the repeated fall-back hour takes the first one (daylight time) and says so', () => {
    expect(datetimeLocalToIso('2027-11-07T01:30', LA)).toEqual({
      ok: true,
      iso: '2027-11-07T01:30:00-07:00',
      repeated: true,
    });
    // Just after the repeated hour: standard time, once.
    expect(datetimeLocalToIso('2027-11-07T02:00', LA)).toEqual({
      ok: true,
      iso: '2027-11-07T02:00:00-08:00',
      repeated: false,
    });
  });

  it('takes the first occurrence east of UTC too (Berlin, 02:30 on 2027-10-31)', () => {
    expect(datetimeLocalToIso('2027-10-31T02:30', 'Europe/Berlin')).toEqual({
      ok: true,
      iso: '2027-10-31T02:30:00+02:00',
      repeated: true,
    });
  });

  it('uses the zone it is given, not the terminal zone', () => {
    expect(datetimeLocalToIso('2026-11-20T17:30', 'Asia/Tokyo')).toEqual({
      ok: true,
      iso: '2026-11-20T17:30:00+09:00',
      repeated: false,
    });
  });

  it('keeps typed seconds and refuses text that is not a date and time', () => {
    expect(datetimeLocalToIso('2026-11-20T17:30:15', LA)).toMatchObject({
      iso: '2026-11-20T17:30:15-08:00',
    });
    expect(datetimeLocalToIso('', LA)).toEqual({ ok: false, reason: 'invalid' });
    expect(datetimeLocalToIso('2026-13-40T17:30', LA)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('nowAsDatetimeLocal in the shop zone', () => {
  it('is the shop clock, to the minute', () => {
    // 2026-11-14 22:30 UTC: 2:30 PM in Los Angeles, 7:30 AM on the 15th in Tokyo.
    const at = new Date('2026-11-14T22:30:45.000Z');
    expect(nowAsDatetimeLocal(at, LA)).toBe('2026-11-14T14:30');
    expect(nowAsDatetimeLocal(at, 'Asia/Tokyo')).toBe('2026-11-15T07:30');
  });
});
