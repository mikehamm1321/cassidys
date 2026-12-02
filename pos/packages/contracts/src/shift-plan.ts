import { z } from 'zod';

/**
 * M9-T09a advance shift planning. A manager drafts next week's shifts, sees the warnings
 * (overlaps, times someone cannot work, someone no longer active), publishes the week, and
 * may change it later (every change is kept with who, when, before and after). Staff read
 * their own published shifts. Planned time is a plan only: it never feeds the time clock,
 * payroll or the labor report.
 *
 * Times are local shop wall-clock times, "HH:MM". An end at or before the start means the
 * shift passes midnight and ends the next day.
 */
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 17:30');
const LocalDate = z.iso.date();
const Instant = z.iso.datetime({ offset: true });
const Role = z.string().trim().min(1).max(40);
const Note = z.string().trim().min(1).max(200);

export const PlannedShiftStateSchema = z.enum(['DRAFT', 'PUBLISHED']);
export type PlannedShiftState = z.infer<typeof PlannedShiftStateSchema>;

export const PlannedShiftSchema = z
  .object({
    id: z.uuid(),
    employeeId: z.uuid(),
    /** The local date the shift starts. */
    date: LocalDate,
    start: LocalTime,
    end: LocalTime,
    /** The end is on the next day. */
    overnight: z.boolean(),
    role: Role.nullable(),
    note: Note.nullable(),
    /** DRAFT until its week is published; staff see only PUBLISHED shifts. */
    state: PlannedShiftStateSchema,
    /** For changes: send the revision you saw. */
    revision: z.number().int().min(1),
  })
  .strict();
export type PlannedShift = z.infer<typeof PlannedShiftSchema>;

/**
 * A time someone cannot work: every week on a weekday (0 = Sunday … 6 = Saturday) or on
 * one date, all day (no times) or between two times.
 */
const UnavailableFields = {
  weekday: z.number().int().min(0).max(6).nullable(),
  date: LocalDate.nullable(),
  start: LocalTime.nullable(),
  end: LocalTime.nullable(),
  note: Note.nullable(),
};
const oneWhen = (u: { weekday: number | null; date: string | null }) =>
  (u.weekday === null) !== (u.date === null);
const bothOrNoTimes = (u: { start: string | null; end: string | null }) =>
  (u.start === null) === (u.end === null) && (u.start === null || u.start !== u.end);

export const UnavailableTimeSchema = z
  .object({ id: z.uuid(), employeeId: z.uuid(), ...UnavailableFields })
  .strict();
export type UnavailableTimeEntry = z.infer<typeof UnavailableTimeSchema>;

export const UnavailableTimeInputSchema = z
  .object(UnavailableFields)
  .strict()
  .refine(oneWhen, 'Give a weekday or a date, not both')
  .refine(bothOrNoTimes, 'Give a start and an end that differ, or neither for all day');
export type UnavailableTimeInput = z.infer<typeof UnavailableTimeInputSchema>;

/** PUT /v1/shift-plan/availability/:employeeId: that person's whole list, replaced. */
export const AvailabilitySetSchema = z
  .object({ unavailable: z.array(UnavailableTimeInputSchema).max(50) })
  .strict();
export type AvailabilitySet = z.infer<typeof AvailabilitySetSchema>;

export const ShiftPlanConflictSchema = z
  .object({
    code: z.enum(['SHIFT_OVERLAP', 'SHIFT_UNAVAILABLE', 'SHIFT_INACTIVE_EMPLOYEE']),
    shiftId: z.uuid(),
    employeeId: z.uuid(),
    otherShiftId: z.uuid().optional(),
    unavailableId: z.uuid().optional(),
    message: z.string(),
  })
  .strict();
export type ShiftPlanConflict = z.infer<typeof ShiftPlanConflictSchema>;

/** The answer to an availability PUT: the person's list as saved. */
export const AvailabilitySavedSchema = z
  .object({ unavailable: z.array(UnavailableTimeSchema) })
  .strict();

/** `error.details` of a 409 SHIFT_PLAN_CONFLICTS: the warnings that stopped the publish. */
export const ShiftPlanConflictDetailsSchema = z
  .object({ conflicts: z.array(ShiftPlanConflictSchema) })
  .strict();

/** GET /v1/shift-plan/weeks/:date: the workweek holding that date. */
export const ShiftPlanWeekSchema = z
  .object({
    /** First and last local date of the workweek (Sunday to Saturday by default). */
    weekStart: LocalDate,
    weekEnd: LocalDate,
    timeZone: z.string(),
    /** When it was last published, and by whom; null if never. */
    published: z.object({ at: Instant, byName: z.string() }).strict().nullable(),
    /** Shifts still waiting for the week to be published (again). */
    draftCount: z.number().int().min(0),
    /** Active people, plus anyone inactive who still has a shift this week. */
    employees: z.array(
      z.object({ id: z.uuid(), displayName: z.string(), active: z.boolean() }).strict(),
    ),
    shifts: z.array(PlannedShiftSchema),
    unavailable: z.array(UnavailableTimeSchema),
    /** Warnings; they never block saving. */
    conflicts: z.array(ShiftPlanConflictSchema),
  })
  .strict();
export type ShiftPlanWeek = z.infer<typeof ShiftPlanWeekSchema>;

const ShiftFields = {
  date: LocalDate,
  start: LocalTime,
  end: LocalTime,
  role: Role.nullable().optional(),
  note: Note.nullable().optional(),
};
const differentTimes = (s: { start: string; end: string }) => s.start !== s.end;
const TIMES_DIFFER = 'The start and end must differ (a shift is at most 24 hours)';

/** POST /v1/shift-plan/shifts (Idempotency-Key): a new shift, a draft until published. */
export const PlannedShiftCreateSchema = z
  .object({ employeeId: z.uuid(), ...ShiftFields })
  .strict()
  .refine(differentTimes, TIMES_DIFFER);
export type PlannedShiftCreate = z.infer<typeof PlannedShiftCreateSchema>;

/** PUT /v1/shift-plan/shifts/:id: the shift as it should be, at the revision you saw. */
export const PlannedShiftChangeSchema = z
  .object({ employeeId: z.uuid(), ...ShiftFields, expectedRevision: z.number().int().min(1) })
  .strict()
  .refine(differentTimes, TIMES_DIFFER);
export type PlannedShiftChange = z.infer<typeof PlannedShiftChangeSchema>;

/** DELETE /v1/shift-plan/shifts/:id?expectedRevision=N */
export const PlannedShiftDeleteQuerySchema = z
  .object({ expectedRevision: z.coerce.number().int().min(1) })
  .strict();

/**
 * POST /v1/shift-plan/weeks/:date/publish (Idempotency-Key). With warnings the hub refuses
 * (409 SHIFT_PLAN_CONFLICTS) unless `acknowledgeConflicts` is true.
 */
export const ShiftPlanPublishSchema = z
  .object({ acknowledgeConflicts: z.boolean().optional() })
  .strict();
export type ShiftPlanPublish = z.infer<typeof ShiftPlanPublishSchema>;

/** GET /v1/shift-plan/mine: the signed-in person's published shifts from today on. */
export const MyPlannedShiftsSchema = z
  .object({
    from: LocalDate,
    shifts: z.array(
      z
        .object({
          id: z.uuid(),
          date: LocalDate,
          start: LocalTime,
          end: LocalTime,
          overnight: z.boolean(),
          role: z.string().nullable(),
          note: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();
export type MyPlannedShifts = z.infer<typeof MyPlannedShiftsSchema>;
