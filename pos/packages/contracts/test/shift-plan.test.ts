import { describe, expect, it } from 'vitest';
import {
  AvailabilitySetSchema,
  PlannedShiftChangeSchema,
  PlannedShiftCreateSchema,
  ShiftPlanPublishSchema,
} from '../src/shift-plan';

const EMPLOYEE = '019a0000-0000-7000-8000-0000000000a1';

describe('shift plan contracts (M9-T09a)', () => {
  it('takes a shift with local times, overnight allowed, strict on extra fields', () => {
    const ok = PlannedShiftCreateSchema.safeParse({
      employeeId: EMPLOYEE,
      date: '2026-11-13',
      start: '17:00',
      end: '01:00',
      role: ' Driver ',
    });
    expect(ok.success && ok.data.role).toBe('Driver');
    for (const bad of [
      { start: '17:00', end: '17:00' },
      { start: '24:00', end: '01:00' },
      { start: '5:00', end: '09:00' },
      { start: '10:00', end: '14:00', payRate: 2000 },
    ])
      expect(
        PlannedShiftCreateSchema.safeParse({ employeeId: EMPLOYEE, date: '2026-11-13', ...bad })
          .success,
      ).toBe(false);
  });

  it('a change needs the revision seen', () => {
    const base = { employeeId: EMPLOYEE, date: '2026-11-13', start: '10:00', end: '14:00' };
    expect(PlannedShiftChangeSchema.safeParse(base).success).toBe(false);
    expect(PlannedShiftChangeSchema.safeParse({ ...base, expectedRevision: 1 }).success).toBe(true);
  });

  it('an unavailable time is a weekday or a date, all day or with both times', () => {
    const parse = (u: object) =>
      AvailabilitySetSchema.safeParse({
        unavailable: [{ weekday: null, date: null, start: null, end: null, note: null, ...u }],
      }).success;
    expect(parse({ weekday: 2, start: '09:00', end: '15:00' })).toBe(true);
    expect(parse({ date: '2026-11-26' })).toBe(true);
    expect(parse({ weekday: 0, start: '22:00', end: '06:00' })).toBe(true);
    expect(parse({})).toBe(false);
    expect(parse({ weekday: 2, date: '2026-11-26' })).toBe(false);
    expect(parse({ weekday: 2, start: '09:00' })).toBe(false);
    expect(parse({ weekday: 2, start: '09:00', end: '09:00' })).toBe(false);
    expect(parse({ weekday: 7 })).toBe(false);
  });

  it('publishing takes only the acknowledgement', () => {
    expect(ShiftPlanPublishSchema.safeParse({}).success).toBe(true);
    expect(ShiftPlanPublishSchema.safeParse({ acknowledgeConflicts: true }).success).toBe(true);
    expect(ShiftPlanPublishSchema.safeParse({ acknowledge: true }).success).toBe(false);
  });
});
