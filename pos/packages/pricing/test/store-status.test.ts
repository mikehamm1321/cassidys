import { describe, expect, it } from 'vitest';
import { DayOfWeekSchema, HoursSchema } from '@cassidys/contracts';
import { isStoreOpen, storeMessage, storeStatus } from '../src/index';
import { localParts } from '../src/engine/time';

const TZ = 'America/Los_Angeles';
/** Mon 2026-11-09 is a Monday; times are Pacific (UTC-8 in November). */
const at = (date: string, time: string) => `${date}T${time}:00-08:00`;
const hours = HoursSchema.parse({
  MON: [{ open: '11:00', close: '21:00' }],
  TUE: [{ open: '11:00', close: '21:00' }],
  WED: [],
  THU: [
    { open: '11:00', close: '14:00' },
    { open: '14:00', close: '21:00' },
  ],
  FRI: [{ open: '11:00', close: '22:00' }],
  SAT: [{ open: '11:00', close: '01:00' }],
  SUN: [{ open: '12:00', close: '20:00' }],
});

describe('store status for the AI agent (M7-T08)', () => {
  it('is open until the end of the current hours', () => {
    const s = storeStatus(hours, at('2026-11-09', '18:30'), TZ);
    expect(s).toEqual({ open: true, hoursKnown: true, closesAt: '21:00' });
    expect(storeMessage(s)).toBe("We're open until 9:00 PM.");
  });

  it('runs back-to-back hours together', () => {
    const s = storeStatus(hours, at('2026-11-12', '12:00'), TZ);
    expect(s.closesAt).toBe('21:00');
  });

  it('ends when ranges chain all the way round the clock', () => {
    const round = HoursSchema.parse({
      MON: [
        { open: '11:00', close: '23:00' },
        { open: '23:00', close: '11:00' },
      ],
    });
    const s = storeStatus(round, at('2026-11-09', '12:00'), TZ);
    expect(s.open).toBe(true);
    expect(['11:00', '23:00']).toContain(s.closesAt);
  });

  it('opens later today, tomorrow, or on a named day', () => {
    const early = storeStatus(hours, at('2026-11-09', '09:15'), TZ);
    expect(early).toEqual({
      open: false,
      hoursKnown: true,
      opensAt: { day: 'MON', time: '11:00', inDays: 0 },
    });
    expect(storeMessage(early)).toBe("We're closed right now. We open today at 11:00 AM.");

    const late = storeStatus(hours, at('2026-11-09', '21:00'), TZ);
    expect(late.opensAt).toEqual({ day: 'TUE', time: '11:00', inDays: 1 });
    expect(storeMessage(late)).toBe("We're closed right now. We open tomorrow at 11:00 AM.");

    // Tuesday night: Wednesday is closed all day, so the next opening is Thursday.
    const tuesday = storeStatus(hours, at('2026-11-10', '22:00'), TZ);
    expect(tuesday.opensAt).toEqual({ day: 'THU', time: '11:00', inDays: 2 });
    expect(storeMessage(tuesday)).toBe("We're closed right now. We open Thursday at 11:00 AM.");
  });

  it('keeps hours that run past midnight open in the small hours', () => {
    const s = storeStatus(hours, at('2026-11-15', '00:30'), TZ);
    expect(s).toEqual({ open: true, hoursKnown: true, closesAt: '01:00' });
    expect(storeMessage(s)).toBe("We're open until 1:00 AM.");
    const after = storeStatus(hours, at('2026-11-15', '01:00'), TZ);
    expect(after.opensAt).toEqual({ day: 'SUN', time: '12:00', inDays: 0 });
    expect(storeMessage(after)).toBe("We're closed right now. We open today at 12:00 PM.");
  });

  it('is open without hours, and closed for good with no open day', () => {
    const none = storeStatus({}, at('2026-11-09', '03:00'), TZ);
    expect(none).toEqual({ open: true, hoursKnown: false });
    expect(storeMessage(none)).toBe("We're open.");
    const never = storeStatus(HoursSchema.parse({ MON: [] }), at('2026-11-09', '12:00'), TZ);
    expect(never).toEqual({ open: false, hoursKnown: true });
    expect(storeMessage(never)).toBe("We're closed right now.");
    // Open only on Mondays, and Monday's hours are over: a week from today.
    const weekly = HoursSchema.parse({ MON: [{ open: '11:00', close: '14:00' }] });
    const s = storeStatus(weekly, at('2026-11-09', '15:00'), TZ);
    expect(s.opensAt).toEqual({ day: 'MON', time: '11:00', inDays: 7 });
    expect(storeMessage(s)).toBe("We're closed right now. We open next Monday at 11:00 AM.");
  });

  it('agrees with the pricing engine at every half hour of the week', () => {
    const mismatches: string[] = [];
    for (let day = 9; day <= 15; day++) {
      for (let minutes = 0; minutes < 24 * 60; minutes += 30) {
        const time = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
        const iso = at(`2026-11-${String(day).padStart(2, '0')}`, time);
        const s = storeStatus(hours, iso, TZ);
        if (s.open !== isStoreOpen(hours, localParts(iso, TZ))) mismatches.push(iso);
        // Closed always says when it opens next (every day but Wednesday has hours).
        if (!s.open && s.opensAt === undefined) mismatches.push(`no opening at ${iso}`);
        if (s.open && s.closesAt === undefined) mismatches.push(`no closing at ${iso}`);
      }
    }
    expect(mismatches).toEqual([]);
    expect(DayOfWeekSchema.options).toHaveLength(7);
  });
});
