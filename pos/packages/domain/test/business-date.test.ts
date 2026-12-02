import { describe, expect, it } from 'vitest';
import { addDays, businessDate, localDateTime } from '../src/time/index';

const LA = 'America/Los_Angeles';

describe('business date (M3-T04, Q-14)', () => {
  it('counts orders before the cutoff as the previous day', () => {
    // 02:30 Saturday Pacific is still Friday's business.
    expect(businessDate(new Date('2026-11-07T10:30:00Z'), LA)).toBe('2026-11-06');
    // 04:00 sharp starts the new day.
    expect(businessDate(new Date('2026-11-07T12:00:00Z'), LA)).toBe('2026-11-07');
    expect(businessDate(new Date('2026-11-07T11:59:00Z'), LA)).toBe('2026-11-06');
    // A dinner order is plainly that day.
    expect(businessDate(new Date('2026-11-08T03:00:00Z'), LA)).toBe('2026-11-07');
  });

  it('honours the configured cutoff, including the database TIME format and midnight', () => {
    const at = new Date('2026-11-07T10:30:00Z'); // 02:30 Pacific
    expect(businessDate(at, LA, '02:00')).toBe('2026-11-07');
    expect(businessDate(at, LA, '03:00:00')).toBe('2026-11-06');
    expect(businessDate(at, LA, '00:00')).toBe('2026-11-07');
  });

  it('rolls across months, years and the DST change', () => {
    expect(businessDate(new Date('2026-12-01T09:00:00Z'), LA)).toBe('2026-11-30'); // 01:00 Dec 1 Pacific
    expect(businessDate(new Date('2027-01-01T10:00:00Z'), LA)).toBe('2026-12-31');
    // DST ends 2026-11-01 02:00 Pacific; 01:30 PDT (08:30Z) and 01:30 PST (09:30Z) are both before the cutoff.
    expect(businessDate(new Date('2026-11-01T08:30:00Z'), LA)).toBe('2026-10-31');
    expect(businessDate(new Date('2026-11-01T09:30:00Z'), LA)).toBe('2026-10-31');
    expect(businessDate(new Date('2026-11-01T12:30:00Z'), LA)).toBe('2026-11-01');
    expect(localDateTime(new Date('2026-11-01T12:30:00Z'), LA)).toEqual({
      date: '2026-11-01',
      time: '04:30',
    });
  });

  it('does calendar arithmetic without time zones', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
