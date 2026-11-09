import { describe, expect, it } from 'vitest';
import { dayPayCents, laborByDay, rateOn, type PayRate } from '../src/labor/cost';

const day = (workday: string, regular: number, overtime = 0, doubleTime = 0) => ({
  workday,
  workedMinutes: regular + overtime + doubleTime,
  regularMinutes: regular,
  overtimeMinutes: overtime,
  doubleTimeMinutes: doubleTime,
});

describe('labor cost (M9-T09)', () => {
  it('pays regular, overtime at 1.5× and double time at 2×, to the cent', () => {
    // $18.00/h: 8 h = 144.00; 8 h + 1 h OT = 144.00 + 27.00; + 30 min DT = + 18.00.
    expect(dayPayCents(day('d', 480), 1800)).toBe(14_400);
    expect(dayPayCents(day('d', 480, 60), 1800)).toBe(17_100);
    expect(dayPayCents(day('d', 480, 240, 30), 1800)).toBe(14_400 + 10_800 + 1800);
    // $16.75/h × 7 min = 1.954… → 1.95; × 9 min = 2.5125 → 2.51; 1 min OT = 0.41875 → 0.42.
    expect(dayPayCents(day('d', 7), 1675)).toBe(195);
    expect(dayPayCents(day('d', 9), 1675)).toBe(251);
    expect(dayPayCents(day('d', 0, 1), 1675)).toBe(42);
    // Exactly half a cent rounds up: $0.30/h × 1 min = 0.5 cents → 1 cent.
    expect(dayPayCents(day('d', 1), 30)).toBe(1);
  });

  it('uses the rate in effect that day; the newest entry wins for the same date', () => {
    const rates: PayRate[] = [
      { effectiveFrom: '2026-11-01', hourlyCents: 1700, createdAt: '2026-10-30T10:00:00Z' },
      { effectiveFrom: '2026-11-08', hourlyCents: 1800, createdAt: '2026-11-07T10:00:00Z' },
      // A typo fixed the same day:
      { effectiveFrom: '2026-11-08', hourlyCents: 1850, createdAt: '2026-11-07T11:00:00Z' },
    ];
    expect(rateOn(rates, '2026-10-31')).toBeUndefined();
    expect(rateOn(rates, '2026-11-07')).toBe(1700);
    expect(rateOn(rates, '2026-11-08')).toBe(1850);
    expect(rateOn([...rates].reverse(), '2026-11-20')).toBe(1850);
  });

  it('adds up each day, and counts hours without a rate apart (not as free)', () => {
    const rows = laborByDay(
      [
        {
          name: 'Ana',
          days: [day('2026-11-09', 480, 60), day('2026-11-10', 300)],
          rates: [
            { effectiveFrom: '2026-11-01', hourlyCents: 1800, createdAt: '2026-11-01T00:00:00Z' },
            // A raise from Tuesday: Monday keeps the old rate.
            { effectiveFrom: '2026-11-10', hourlyCents: 2000, createdAt: '2026-11-09T00:00:00Z' },
          ],
        },
        { name: 'Ben', days: [day('2026-11-09', 240), day('2026-11-12', 120)], rates: [] },
      ],
      ['2026-11-09', '2026-11-10', '2026-11-11'],
    );
    expect(rows).toEqual([
      {
        workday: '2026-11-09',
        workedMinutes: 780,
        payCents: 17_100,
        unpricedMinutes: 240,
        missingRates: ['Ben'],
      },
      {
        workday: '2026-11-10',
        workedMinutes: 300,
        payCents: 10_000, // 5 h at $20.00
        unpricedMinutes: 0,
        missingRates: [],
      },
      {
        workday: '2026-11-11',
        workedMinutes: 0,
        payCents: 0,
        unpricedMinutes: 0,
        missingRates: [],
      },
    ]);
  });
});
