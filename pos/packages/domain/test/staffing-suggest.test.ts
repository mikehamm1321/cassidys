import { describe, expect, it } from 'vitest';
import { DEFAULT_STAFFING_SETTINGS, type StaffingDay } from '@cassidys/contracts';
import {
  businessDayHours,
  suggestStaffing,
  typicalLoad,
  type StaffingDayInput,
  type StaffingHistoryDay,
  type StaffingShift,
  type StoreHours,
} from '../src/labor/staffing-suggest';

/**
 * M9-T11: staffing suggestions, every expected number worked out by hand. The week planned
 * is Sunday 2026-11-15 to Saturday 2026-11-21 (2026-11-20 is a Friday). Shop hours: Friday
 * 11 AM to 10 PM, Saturday 11 AM to 1 AM (past midnight), no other day set. Business day
 * cutoff 4 AM. Defaults: 8 orders per person-hour, at least 2 people, 6 weeks looked at.
 */
const FRI = '2026-11-20';
const SAT = '2026-11-21';
const SUN = '2026-11-15';
const HOURS: StoreHours = {
  FRI: [{ open: '11:00', close: '22:00' }],
  SAT: [{ open: '11:00', close: '01:00' }],
};
const PAST_FRIDAYS = [
  '2026-11-06',
  '2026-10-30',
  '2026-10-23',
  '2026-10-16',
  '2026-10-09',
  '2026-10-02',
];

/** A past day with these orders per hour (others 0). */
function past(date: string, byHour: Record<number, number>): StaffingHistoryDay {
  return { date, ordersByHour: Array.from({ length: 24 }, (_, h) => byHour[h] ?? 0) };
}
/** Past Fridays where hour `hour` had these counts, newest first. */
function fridays(hour: number, counts: number[]): StaffingHistoryDay[] {
  return counts.map((c, i) => past(PAST_FRIDAYS[i] ?? '', { [hour]: c }));
}
function day(date: string, history: StaffingHistoryDay[], daysLooked = 6): StaffingDayInput {
  return { date, daysLooked, history };
}
function run(
  days: StaffingDayInput[],
  opts: {
    shifts?: StaffingShift[];
    hours?: StoreHours;
    settings?: Partial<typeof DEFAULT_STAFFING_SETTINGS>;
  } = {},
): StaffingDay[] {
  return suggestStaffing({
    days,
    hours: opts.hours ?? HOURS,
    cutoff: '04:00',
    settings: { ...DEFAULT_STAFFING_SETTINGS, ...opts.settings },
    shifts: opts.shifts ?? [],
  });
}
function at(d: StaffingDay | undefined, hour: number) {
  const found = d?.hours.find((h) => h.hour === hour);
  if (found === undefined) throw new Error(`no hour ${String(hour)}`);
  return found;
}
const shift = (employeeId: string, date: string, start: string, end: string): StaffingShift => ({
  employeeId,
  date,
  start,
  end,
});

describe('typical load (median)', () => {
  it('takes the middle value of an odd count and the lower middle of an even count', () => {
    expect(typicalLoad([])).toBe(0);
    expect(typicalLoad([5])).toBe(5);
    expect(typicalLoad([10, 30, 17, 25, 9])).toBe(17); // 9, 10, 17, 25, 30
    expect(typicalLoad([4, 2])).toBe(2);
    expect(typicalLoad([23, 18, 31, 20, 25, 22])).toBe(22); // 18, 20, 22 | 23, 25, 31
  });
});

describe('staffing suggestions (M9-T11)', () => {
  it('1. even count: Friday 6 PM, the example from the task card', () => {
    const [fri] = run([day(FRI, fridays(18, [23, 18, 31, 20, 25, 22]))]);
    const six = at(fri, 18);
    // Lower median 22; 22 ÷ 8 = 2.75, rounded up to 3.
    expect(six).toMatchObject({ open: true, typicalOrders: 22, suggested: 3, planned: 0 });
    expect(six.explanation).toBe(
      'Fri 6 PM: typical 22 orders over 6 Fridays (18, 20, 22, 23, 25, 31) ÷ 8 per person = 3',
    );
    expect(fri?.note).toBeNull();
    expect(fri?.historyDates).toEqual(PAST_FRIDAYS);
  });

  it('2. odd count: the middle of five days', () => {
    const [fri] = run([day(FRI, fridays(19, [10, 30, 17, 25, 9]))]);
    // 9, 10, 17, 25, 30 → 17; 17 ÷ 8 = 2.125, rounded up to 3.
    expect(at(fri, 19)).toMatchObject({ typicalOrders: 17, suggested: 3 });
    expect(fri?.note).toBe('Based on 5 Fridays with orders out of the last 6 Fridays.');
  });

  it('3. one freak day does not move the suggestion', () => {
    const [fri] = run([day(FRI, fridays(20, [16, 16, 17, 16, 95, 16]))]);
    // 16, 16, 16, 16, 17, 95 → 16; 16 ÷ 8 = 2. (The average, 29.3, would have said 4.)
    expect(at(fri, 20)).toMatchObject({ typicalOrders: 16, suggested: 2 });
  });

  it('4. closed hours suggest 0, even when an order came in', () => {
    const history = PAST_FRIDAYS.slice(0, 3).map((d) => past(d, { 10: 5, 21: 9, 22: 4 }));
    const [fri] = run([day(FRI, history)]);
    // 10 AM is before opening and 10 PM is closing time: 0. 9 PM is open: 9 ÷ 8 → 2.
    expect(at(fri, 10)).toMatchObject({ open: false, typicalOrders: 5, suggested: 0 });
    expect(at(fri, 10).explanation).toBe('Fri 10 AM: the shop is closed, so 0');
    expect(at(fri, 22)).toMatchObject({ open: false, suggested: 0 });
    expect(at(fri, 21)).toMatchObject({ open: true, typicalOrders: 9, suggested: 2 });
    // Sunday has no hours set while other days do: closed all day.
    const [sun] = run([
      day(
        SUN,
        PAST_FRIDAYS.slice(0, 3).map((d) => past(d, { 12: 30 })),
      ),
    ]);
    expect(sun?.hours.every((h) => !h.open && h.suggested === 0)).toBe(true);
  });

  it('5. a quiet open hour is raised to the minimum staff', () => {
    const [fri] = run([day(FRI, fridays(11, [3, 4, 5]))]);
    // 4 ÷ 8 = 0.5 → 1, raised to 2.
    expect(at(fri, 11)).toMatchObject({ typicalOrders: 4, suggested: 2 });
    expect(at(fri, 11).explanation).toBe(
      'Fri 11 AM: typical 4 orders over 3 Fridays (3, 4, 5) ÷ 8 per person = 1, raised to the minimum of 2',
    );
    // Open but no orders on a typical day: 0 → the minimum.
    expect(at(fri, 12)).toMatchObject({ typicalOrders: 0, suggested: 2 });
    // With no minimum the count stands; with 5 per person 4 orders still need 1.
    const [none] = run([day(FRI, fridays(11, [3, 4, 5]))], {
      settings: { minimumStaff: 0, ordersPerPersonHour: 5 },
    });
    expect(at(none, 11)).toMatchObject({ suggested: 1 });
    expect(at(none, 12)).toMatchObject({ suggested: 0 });
  });

  it('6. fewer than 3 past days: not enough history, nothing suggested, planned still shown', () => {
    const [fri] = run([day(FRI, fridays(18, [20, 24]))], {
      shifts: [shift('ana', FRI, '17:00', '22:00')],
    });
    expect(fri?.enoughHistory).toBe(false);
    expect(fri?.note).toBe(
      'Not enough history: 2 Fridays with orders out of the last 6 Fridays (3 needed). Nothing is suggested for this day.',
    );
    expect(fri?.hours.every((h) => h.suggested === null && h.difference === null)).toBe(true);
    expect(at(fri, 18)).toMatchObject({ typicalOrders: null, planned: 1 });
    expect(at(fri, 18).explanation).toBe(
      'Fri 6 PM: not enough history (2 Fridays with orders, 3 needed), so nothing is suggested',
    );
    const [one] = run([day(FRI, fridays(18, [20]))]);
    expect(one?.note).toContain('1 Friday with orders');
  });

  it('7. a shift passing midnight counts in the hours after midnight of its business day', () => {
    const history = PAST_FRIDAYS.slice(0, 3).map((d) => past(d, { 0: 10 }));
    const days = run([day(SUN, history), day(FRI, history), day(SAT, history)], {
      shifts: [
        shift('ana', SAT, '17:00', '01:00'),
        shift('ben', FRI, '20:00', '02:00'),
        // The Saturday before the week, 10 PM to 6 AM: Sunday's 4 and 5 AM.
        shift('cal', '2026-11-14', '22:00', '06:00'),
      ],
    });
    const [sun, fri, sat] = days;
    // Saturday: 5 PM to 11 PM, then 12 AM (Sunday morning, still Saturday's business day).
    for (const h of [17, 23, 0]) expect(at(sat, h).planned).toBe(1);
    expect(at(sat, 1).planned).toBe(0);
    expect(at(sat, 16).planned).toBe(0);
    // Saturday's hours run past midnight: 12 AM is open (10 orders → 2), 1 AM closed.
    expect(at(sat, 0)).toMatchObject({ afterMidnight: true, open: true, suggested: 2 });
    expect(at(sat, 0).explanation).toMatch(/^Sat 12 AM \(after midnight\): typical 10 orders/);
    expect(at(sat, 1)).toMatchObject({ open: false, suggested: 0 });
    // Friday's closer: 8 PM to 11 PM, 12 AM and 1 AM after midnight; not Saturday's.
    for (const h of [20, 23, 0, 1]) expect(at(fri, h).planned).toBe(1);
    expect(at(fri, 2).planned).toBe(0);
    // Ben's 12 AM to 2 AM (calendar Saturday) are Friday's business day: Saturday's 12 AM
    // (calendar Sunday) has Ana alone, and Saturday's morning hours nobody.
    expect(at(sat, 0)).toMatchObject({ planned: 1, partlyPlanned: 0 });
    expect(at(sat, 4).planned).toBe(0);
    // Friday closes at 10 PM: the 12 AM orders are outside its hours.
    expect(at(fri, 0)).toMatchObject({ open: false, suggested: 0, difference: 1 });
    // The overnight shift from before the week reaches Sunday 4 and 5 AM only.
    expect(at(sun, 4).planned).toBe(1);
    expect(at(sun, 5).planned).toBe(1);
    expect(at(sun, 6).planned).toBe(0);
    // Its 12 AM to 4 AM are the previous business day's, which is not in the week.
    expect(at(sun, 0).planned).toBe(0);
  });

  it('8. half-covered hours count as partly planned, not as a person', () => {
    const [fri] = run([day(FRI, fridays(17, [16, 16, 16]))], {
      shifts: [shift('ana', FRI, '17:00', '22:00'), shift('ben', FRI, '17:30', '22:00')],
    });
    // 5 PM: Ana the whole hour, Ben from 5:30. 16 ÷ 8 = 2 suggested, 1 planned: short 1.
    expect(at(fri, 17)).toMatchObject({
      suggested: 2,
      planned: 1,
      partlyPlanned: 1,
      difference: -1,
    });
    expect(at(fri, 18)).toMatchObject({ planned: 2, partlyPlanned: 0 });
  });

  it('9. one person with two shifts in an hour counts once', () => {
    const [fri] = run([day(FRI, fridays(17, [8, 8, 8]))], {
      shifts: [
        // Overlapping, together 5:00 to 5:50: part of the hour.
        shift('ana', FRI, '17:00', '17:40'),
        shift('ana', FRI, '17:10', '17:50'),
        // Back to back, together the whole hour.
        shift('ben', FRI, '17:00', '17:30'),
        shift('ben', FRI, '17:30', '18:00'),
      ],
    });
    expect(at(fri, 17)).toMatchObject({ planned: 1, partlyPlanned: 1 });
  });

  it('10. the difference: below 0 is short, above 0 is over', () => {
    const shifts = ['a', 'b', 'c', 'd'].map((p) => shift(p, FRI, '18:00', '20:00'));
    shifts.push(shift('e', FRI, '19:00', '20:00'));
    const [fri] = run(
      [
        day(
          FRI,
          fridays(18, [40, 40, 40]).map((h) => ({
            ...h,
            ordersByHour: h.ordersByHour.map((c, i) => (i === 19 ? 17 : c)),
          })),
        ),
      ],
      { shifts },
    );
    // 6 PM: 40 ÷ 8 = 5 suggested, 4 planned → −1. 7 PM: 17 ÷ 8 → 3 suggested, 5 planned → +2.
    expect(at(fri, 18)).toMatchObject({ suggested: 5, planned: 4, difference: -1 });
    expect(at(fri, 19)).toMatchObject({ suggested: 3, planned: 5, difference: 2 });
    // 8 PM: nobody planned, typical 0 → minimum 2 → short 2.
    expect(at(fri, 20)).toMatchObject({ suggested: 2, planned: 0, difference: -2 });
  });

  it('11. with no shop hours set, an hour is open when it usually has orders', () => {
    const history = PAST_FRIDAYS.slice(0, 3).map((d, i) => past(d, { 12: 9, 15: i === 0 ? 4 : 0 }));
    const [fri] = run([day(FRI, history)], { hours: {} });
    expect(at(fri, 12)).toMatchObject({ open: true, typicalOrders: 9, suggested: 2 });
    // 3 PM: 0, 0, 4 → typical 0: counted as closed.
    expect(at(fri, 15)).toMatchObject({ open: false, typicalOrders: 0, suggested: 0 });
    expect(at(fri, 15).explanation).toBe(
      'Fri 3 PM: no shop hours are set and a typical Friday has no orders at this hour, so 0',
    );
  });

  it('12. hours run in business-day order from the cutoff, and the answer is deterministic', () => {
    expect(businessDayHours('04:00')).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3,
    ]);
    expect(businessDayHours('00:00')[0]).toBe(0);
    const history = fridays(18, [23, 18, 31, 20, 25, 22]);
    const [a] = run([day(FRI, history)]);
    expect(a?.hours.map((h) => h.hour)).toEqual(businessDayHours('04:00'));
    expect(a?.hours.filter((h) => h.afterMidnight).map((h) => h.hour)).toEqual([0, 1, 2, 3]);
    // Same input, same answer; the order of the past days does not change the numbers.
    const [b] = run([day(FRI, [...history].reverse())]);
    expect(b?.hours.map((h) => [h.suggested, h.explanation])).toEqual(
      a?.hours.map((h) => [h.suggested, h.explanation]),
    );
    expect(run([day(FRI, history)])).toEqual(run([day(FRI, history)]));
  });
});
