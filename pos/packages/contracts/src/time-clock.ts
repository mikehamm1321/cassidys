import { z } from 'zod';
import { PinLoginRequestSchema } from './staff';

/**
 * M9-T08b time clock punches. A punch is made on a paired terminal with the employee's
 * PIN (the same lockouts as sign-in); it never starts a POS session.
 */
export const TimePunchActionSchema = z.enum([
  'CLOCK_IN',
  'CLOCK_OUT',
  'MEAL_START',
  'REST_START',
  'BREAK_END',
]);
export type TimePunchAction = z.infer<typeof TimePunchActionSchema>;

/** POST /v1/time-clock/punch (device): the PIN (and the name tapped, if any) and what to do. */
export const TimePunchRequestSchema = PinLoginRequestSchema.extend({
  action: TimePunchActionSchema,
}).strict();
export type TimePunchRequest = z.infer<typeof TimePunchRequestSchema>;

/** POST /v1/time-clock/status (device): the PIN only, to show the right buttons. */
export const TimeStatusRequestSchema = PinLoginRequestSchema.strict();

export const TimeBreakSchema = z
  .object({
    kind: z.enum(['MEAL', 'REST']),
    startAt: z.iso.datetime({ offset: true }),
    endAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

/** Where an employee stands now, and what the punch did (if one was made). */
export const TimeClockStateSchema = z
  .object({
    employee: z.object({ id: z.uuid(), displayName: z.string() }).strict(),
    status: z.enum(['OFF', 'WORKING', 'ON_MEAL', 'ON_REST']),
    shift: z
      .object({
        id: z.uuid(),
        clockInAt: z.iso.datetime({ offset: true }),
        clockOutAt: z.iso.datetime({ offset: true }).nullable(),
        breaks: z.array(TimeBreakSchema),
        /** Worked so far (meal breaks unpaid, rest breaks paid), whole minutes. */
        workedMinutes: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    /** The punch just made, and when. */
    punched: z
      .object({ action: TimePunchActionSchema, at: z.iso.datetime({ offset: true }) })
      .strict()
      .optional(),
  })
  .strict();
export type TimeClockState = z.infer<typeof TimeClockStateSchema>;

// ---- M9-T08c: the manager's timesheet, fixes and payroll export (TIME_MANAGE) ----------

const Instant = z.iso.datetime({ offset: true });

export const TimeShiftSchema = z
  .object({
    id: z.uuid(),
    employeeId: z.uuid(),
    clockInAt: Instant,
    clockOutAt: Instant.nullable(),
    /** For fixes: send the revision you saw. */
    revision: z.number().int().min(1),
    breaks: z.array(TimeBreakSchema),
    /** A manager changed or added it (the edit log keeps who, why, before and after). */
    edited: z.boolean(),
  })
  .strict();
export type TimeShift = z.infer<typeof TimeShiftSchema>;

export const LaborFlagSchema = z
  .object({
    code: z.string(),
    shiftId: z.string().optional(),
    workday: z.string().optional(),
    minutes: z.number().int().optional(),
    message: z.string(),
  })
  .strict();

const Minutes = z.number().int().min(0);
export const LaborDaySchema = z
  .object({
    workday: z.iso.date(),
    workedMinutes: Minutes,
    regularMinutes: Minutes,
    overtimeMinutes: Minutes,
    doubleTimeMinutes: Minutes,
  })
  .strict();

/** GET /v1/time-clock/timesheet?from&to (business dates): every employee with hours. */
export const TimesheetSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone: z.string(),
    employees: z.array(
      z
        .object({
          employee: z
            .object({ id: z.uuid(), displayName: z.string(), active: z.boolean() })
            .strict(),
          shifts: z.array(TimeShiftSchema),
          days: z.array(LaborDaySchema),
          totals: z
            .object({
              workedMinutes: Minutes,
              regularMinutes: Minutes,
              overtimeMinutes: Minutes,
              doubleTimeMinutes: Minutes,
            })
            .strict(),
          flags: z.array(LaborFlagSchema),
        })
        .strict(),
    ),
  })
  .strict();
export type Timesheet = z.infer<typeof TimesheetSchema>;

const ShiftTimesSchema = z.object({
  clockInAt: Instant,
  clockOutAt: Instant.nullable(),
  breaks: z
    .array(
      z
        .object({ kind: z.enum(['MEAL', 'REST']), startAt: Instant, endAt: Instant.nullable() })
        .strict(),
    )
    .max(20),
  /** Why: kept with the before and after (1–200 characters). */
  reason: z.string().trim().min(1).max(200),
});

/** PUT /v1/time-clock/shifts/:id: the shift as it should be, at the revision you saw. */
export const TimeShiftFixSchema = ShiftTimesSchema.extend({
  expectedRevision: z.number().int().min(1),
}).strict();
export type TimeShiftFix = z.infer<typeof TimeShiftFixSchema>;

/** POST /v1/time-clock/shifts: a shift someone forgot to punch. */
export const TimeShiftAddSchema = ShiftTimesSchema.extend({ employeeId: z.uuid() }).strict();
export type TimeShiftAdd = z.infer<typeof TimeShiftAddSchema>;
