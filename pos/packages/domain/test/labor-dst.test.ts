import { describe, expect, it } from 'vitest';
import { CALIFORNIA_LABOR, laborSummary, type Shift } from '../src/labor/rules';

/**
 * A5-09: a workday start inside the fall-back repeated hour. On Sunday 2027-11-07 in Los
 * Angeles, 01:30 happens twice: 08:30Z (PDT) and 09:30Z (PST). The workday turns at the
 * first one, so a span starting in the second 01:00-01:30 already belongs to the new
 * workday; no workday may ever be credited negative time.
 */
const policy = { ...CALIFORNIA_LABOR, timeZone: 'America/Los_Angeles', workdayStart: '01:30' };
const NOW = new Date('2027-11-09T00:00:00Z');
const shift = (id: string, clockIn: string, clockOut: string): Shift => ({
  id,
  clockIn: new Date(clockIn),
  clockOut: new Date(clockOut),
  breaks: [],
});

describe('labor: workday start inside the fall-back hour', () => {
  it('a shift starting at 01:15 PST (the second 01:15) credits no workday negative time', () => {
    // 01:15 PST to 03:00 PST: 105 minutes, all after the 2027-11-07 workday began (08:30Z).
    const r = laborSummary(
      [shift('a', '2027-11-07T09:15:00Z', '2027-11-07T11:00:00Z')],
      policy,
      NOW,
    );
    for (const d of r.days) expect(d.workedMinutes).toBeGreaterThanOrEqual(0);
    expect(r.days).toEqual([
      {
        workday: '2027-11-07',
        workedMinutes: 105,
        regularMinutes: 105,
        overtimeMinutes: 0,
        doubleTimeMinutes: 0,
      },
    ]);
    expect(r.totals.workedMinutes).toBe(105);
  });

  it('a meal ending in the second 01:xx splits the shift without a negative day', () => {
    // 23:00 PDT to 03:00 PST (5 h) with a meal 00:30 PDT to 01:10 PST (100 minutes of clock time).
    const r = laborSummary(
      [
        {
          ...shift('b', '2027-11-07T06:00:00Z', '2027-11-07T11:00:00Z'),
          breaks: [
            {
              kind: 'MEAL',
              start: new Date('2027-11-07T07:30:00Z'),
              end: new Date('2027-11-07T09:10:00Z'),
            },
          ],
        },
      ],
      policy,
      NOW,
    );
    // Before the meal: 06:00Z-07:30Z = 90 min on 11-06; after: 09:10Z-11:00Z = 110 min on 11-07.
    expect(r.days.map((d) => [d.workday, d.workedMinutes])).toEqual([
      ['2027-11-06', 90],
      ['2027-11-07', 110],
    ]);
    expect(r.totals.workedMinutes).toBe(200);
  });

  it('a shift across the first 01:30 still splits there', () => {
    // 00:00 PDT to 03:00 PST: 90 minutes before the turn (08:30Z), 150 after.
    const r = laborSummary(
      [shift('c', '2027-11-07T07:00:00Z', '2027-11-07T11:00:00Z')],
      policy,
      NOW,
    );
    expect(r.days.map((d) => [d.workday, d.workedMinutes])).toEqual([
      ['2027-11-06', 90],
      ['2027-11-07', 150],
    ]);
  });
});
