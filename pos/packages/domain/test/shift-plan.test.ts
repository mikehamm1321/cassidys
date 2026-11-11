import { describe, expect, it } from 'vitest';
import {
  describeUnavailable,
  passesMidnight,
  plannedMinutes,
  shiftConflicts,
  type PlannedShiftTimes,
  type UnavailableTime,
} from '../src/labor/shift-plan';

/**
 * M9-T09a: warnings for planned shifts. Wall-clock local times; an end at or before the
 * start passes midnight. 2026-11-08 is a Sunday.
 */
const ANA = { id: 'ana', displayName: 'Ana', active: true };
const BEN = { id: 'ben', displayName: 'Ben', active: true };
const OLD = { id: 'old', displayName: 'Cal', active: false };
const people = [ANA, BEN, OLD];
let n = 0;
const shift = (
  employeeId: string,
  date: string,
  start: string,
  end: string,
): PlannedShiftTimes => ({
  id: `s${String(++n).padStart(2, '0')}`,
  employeeId,
  date,
  start,
  end,
});
const away = (employeeId: string, u: Partial<UnavailableTime>): UnavailableTime => ({
  id: `u${String(++n).padStart(2, '0')}`,
  employeeId,
  weekday: null,
  date: null,
  start: null,
  end: null,
  ...u,
});
const conflicts = (shifts: PlannedShiftTimes[], unavailable: UnavailableTime[] = []) =>
  shiftConflicts({ shifts, unavailable, employees: people });

describe('planned shift times', () => {
  it('an end at or before the start is the next day', () => {
    expect(passesMidnight('17:00', '01:00')).toBe(true);
    expect(passesMidnight('10:00', '16:30')).toBe(false);
    expect(plannedMinutes('17:00', '01:00')).toBe(8 * 60);
    expect(plannedMinutes('10:00', '16:30')).toBe(6.5 * 60);
    expect(plannedMinutes('09:00', '09:00')).toBe(24 * 60);
  });
});

describe('shift conflicts (M9-T09a)', () => {
  it('no warnings for a clean plan, and touching shifts do not overlap', () => {
    expect(
      conflicts([
        shift('ana', '2026-11-09', '10:00', '16:00'),
        shift('ana', '2026-11-09', '16:00', '22:00'),
        shift('ben', '2026-11-09', '12:00', '20:00'),
      ]),
    ).toEqual([]);
  });

  it('two shifts of one person at the same time overlap; other people do not count', () => {
    const a = shift('ana', '2026-11-09', '10:00', '16:00');
    const b = shift('ana', '2026-11-09', '15:00', '21:00');
    const c = shift('ben', '2026-11-09', '10:00', '16:00');
    const found = conflicts([b, a, c]);
    expect(found).toEqual([
      expect.objectContaining({
        code: 'SHIFT_OVERLAP',
        shiftId: a.id,
        otherShiftId: b.id,
        employeeId: 'ana',
      }),
    ]);
    expect(found[0]?.message).toBe(
      'Ana has two shifts at the same time (Monday 2026-11-09 10 AM–4 PM and Monday 2026-11-09 3 PM–9 PM)',
    );
  });

  it('an overnight shift overlaps the next morning’s shift', () => {
    const close = shift('ana', '2026-11-09', '17:00', '02:00');
    const open = shift('ana', '2026-11-10', '01:30', '09:00');
    const fine = shift('ana', '2026-11-10', '02:00', '03:00');
    expect(conflicts([close, open]).map((c) => [c.code, c.shiftId, c.otherShiftId])).toEqual([
      ['SHIFT_OVERLAP', close.id, open.id],
    ]);
    expect(conflicts([close, fine])).toEqual([]);
  });

  it('a shift inside a weekly unavailable time warns; outside it does not', () => {
    // Every Tuesday 9 AM to 3 PM (school).
    const school = away('ana', { weekday: 2, start: '09:00', end: '15:00' });
    const tuesday = shift('ana', '2026-11-10', '14:00', '20:00');
    const after = shift('ana', '2026-11-10', '15:00', '21:00');
    const wednesday = shift('ana', '2026-11-11', '10:00', '14:00');
    const found = conflicts([tuesday, wednesday], [school]);
    expect(found.map((c) => [c.code, c.shiftId, c.unavailableId])).toEqual([
      ['SHIFT_UNAVAILABLE', tuesday.id, school.id],
    ]);
    expect(conflicts([after], [school])).toEqual([]);
    expect(found[0]?.message).toBe(
      'Ana cannot work every Tuesday, 9 AM–3 PM (shift Tuesday 2026-11-10 2 PM–8 PM)',
    );
    // Someone else's unavailable time does not matter.
    expect(conflicts([shift('ben', '2026-11-10', '10:00', '12:00')], [school])).toEqual([]);
  });

  it('an overnight shift runs into a whole unavailable day, and an overnight window the evening before', () => {
    const wedOff = away('ana', { date: '2026-11-11' });
    const tueClose = shift('ana', '2026-11-10', '18:00', '00:30');
    expect(conflicts([tueClose], [wedOff]).map((c) => c.code)).toEqual(['SHIFT_UNAVAILABLE']);
    // Every Sunday 10 PM to Monday 6 AM: a Monday 5 AM shift is inside it.
    const sundayNights = away('ana', { weekday: 0, start: '22:00', end: '06:00' });
    const early = shift('ana', '2026-11-09', '05:00', '09:00');
    const later = shift('ana', '2026-11-09', '06:00', '10:00');
    expect(conflicts([early], [sundayNights]).map((c) => c.shiftId)).toEqual([early.id]);
    expect(conflicts([later], [sundayNights])).toEqual([]);
    expect(describeUnavailable(sundayNights)).toBe('every Sunday, 10 PM–6 AM');
    expect(describeUnavailable(wedOff)).toBe('on 2026-11-11, all day');
  });

  it('a shift for someone no longer active, or not on the staff list, warns', () => {
    const cal = shift('old', '2026-11-12', '11:00', '15:00');
    const ghost = shift('nobody', '2026-11-12', '12:00', '15:00');
    const found = conflicts([ghost, cal]);
    expect(found.map((c) => [c.code, c.shiftId])).toEqual([
      ['SHIFT_INACTIVE_EMPLOYEE', cal.id],
      ['SHIFT_INACTIVE_EMPLOYEE', ghost.id],
    ]);
    expect(found[0]?.message).toBe('Cal is not an active employee (Thursday 2026-11-12)');
  });

  it('lists every warning in start order, and three overlapping shifts make three pairs', () => {
    const a = shift('ana', '2026-11-13', '10:00', '18:00');
    const b = shift('ana', '2026-11-13', '11:00', '13:00');
    const c = shift('ana', '2026-11-13', '12:00', '14:00');
    const off = away('ana', { date: '2026-11-13', start: '12:30', end: '13:30' });
    expect(conflicts([c, b, a], [off]).map((x) => [x.code, x.shiftId])).toEqual([
      ['SHIFT_OVERLAP', a.id],
      ['SHIFT_OVERLAP', a.id],
      ['SHIFT_UNAVAILABLE', a.id],
      ['SHIFT_OVERLAP', b.id],
      ['SHIFT_UNAVAILABLE', b.id],
      ['SHIFT_UNAVAILABLE', c.id],
    ]);
  });
});
