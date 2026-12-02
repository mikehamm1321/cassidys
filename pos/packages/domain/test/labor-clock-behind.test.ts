import { describe, expect, it } from 'vitest';
import { CALIFORNIA_LABOR, laborSummary, type Shift } from '../src/labor/rules';

/**
 * A5-08: when the hub clock steps back, "now" can be earlier than a break the open shift
 * already recorded. The open shift then lasts at least to its last recorded moment, so the
 * summary (the time clock's status screen) never fails on it.
 */
const policy = { ...CALIFORNIA_LABOR, timeZone: 'America/Los_Angeles' };

describe('labor: an open shift when the clock is behind it', () => {
  it('a break that started after "now" counts the shift up to that break', () => {
    const shift: Shift = {
      id: 'a',
      clockIn: new Date('2026-11-19T20:00:00Z'),
      clockOut: null,
      breaks: [{ kind: 'REST', start: new Date('2026-11-19T22:00:00Z'), end: null }],
    };
    const r = laborSummary([shift], policy, new Date('2026-11-19T21:00:00Z'));
    expect(r.totals.workedMinutes).toBe(120);
  });

  it('a break that ended after "now" counts the shift up to its end', () => {
    const shift: Shift = {
      id: 'b',
      clockIn: new Date('2026-11-19T20:00:00Z'),
      clockOut: null,
      breaks: [
        {
          kind: 'MEAL',
          start: new Date('2026-11-19T21:00:00Z'),
          end: new Date('2026-11-19T21:30:00Z'),
        },
      ],
    };
    const r = laborSummary([shift], policy, new Date('2026-11-19T21:10:00Z'));
    // 20:00 to 21:30 with a 30-minute meal: 60 minutes worked.
    expect(r.totals.workedMinutes).toBe(60);
  });
});
