import { z } from 'zod';

/**
 * R3 labor depth (docs/specifications/LABOR_REPORTS.md). Four reports beside the daily
 * labor % report (`GET /v1/reports/labor`), each at most 62 business days, read in one
 * read-only snapshot, each table also as CSV:
 *
 * - `GET /v1/reports/labor/hourly?from&to&step=60|15`: labor against sales by hour or
 *   quarter-hour of the shop's day. Labor dollars, so the owner's only (PAY_RATES_MANAGE,
 *   Q-45). Its totals equal the daily report's for the same dates, to the cent.
 * - `GET /v1/reports/labor/schedule?from&to`: planned (published) against clocked minutes
 *   by day and person. Minutes only, for managers (TIME_MANAGE).
 * - `GET /v1/reports/labor/overtime?week=YYYY-MM-DD`: the workweek's hours, overtime and
 *   double time so far and projected from the published plan. Minutes only, managers.
 * - `GET /v1/reports/time-edits?from&to`: every time-punch edit, managers.
 *
 * Money is integer cents; shares are basis points; time is whole minutes. A ratio whose
 * denominator is 0 is null, never 0.
 */

const BusinessDate = z.iso.date();
const Instant = z.iso.datetime({ offset: true });
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Cents = z.number().int();
const Count = z.number().int().min(0);
const Minutes = z.number().int().min(0);
/** worked − planned: negative when fewer minutes were worked than planned. */
const SignedMinutes = z.number().int();

const PersonSchema = z.object({ id: z.uuid(), displayName: z.string() }).strict();

export const LaborRangeQuerySchema = z.object({ from: BusinessDate, to: BusinessDate }).strict();
export type LaborRangeQuery = z.infer<typeof LaborRangeQuerySchema>;

// ---- hourly ------------------------------------------------------------------------------

export const LaborHourlyQuerySchema = z
  .object({
    from: BusinessDate,
    to: BusinessDate,
    /** Minutes per row: 60 (the default) or 15. */
    step: z.enum(['60', '15']).default('60'),
  })
  .strict();
export type LaborHourlyQuery = z.infer<typeof LaborHourlyQuerySchema>;

/** The ratios shown beside each row; null where the denominator is 0. */
const RatioFields = {
  /** Labor as a share of net sales, basis points (rounded half up); null with no sales. */
  laborBps: z.number().int().nullable(),
  /** Net sales per hour worked, cents; null with no minutes worked. */
  salesPerLaborHourCents: Cents.nullable(),
  /** Orders per hour worked, in hundredths (250 = 2.50); null with no minutes worked. */
  ordersPerLaborHourHundredths: Count.nullable(),
  /** Labor cents per order; null with no orders. */
  laborCentsPerOrder: Cents.nullable(),
};

const SlotFigures = {
  /** Minutes worked in the slot (meal breaks are not work; rest breaks are). */
  workedMinutes: Minutes,
  /** Pay for those minutes (see `rule`); excludes `unpricedMinutes`. */
  laborCents: Count,
  /** Minutes worked by someone with no pay rate that day: not in laborCents. */
  unpricedMinutes: Minutes,
  /** Net sales (after discounts, before tax and fees) of the orders sent in the slot. */
  netSalesCents: Cents,
  /** Orders sent in the slot. */
  orders: Count,
  ...RatioFields,
};

/** One hour or quarter-hour of the shop's day, added up over every date in the range. */
export const LaborHourlySlotSchema = z
  .object({
    /** Local wall-clock start, "HH:MM"; rows run from the business-day cutoff (04:00). */
    start: LocalTime,
    /** Local wall-clock end (exclusive). */
    end: LocalTime,
    ...SlotFigures,
  })
  .strict();
export type LaborHourlySlot = z.infer<typeof LaborHourlySlotSchema>;

export const LaborHourlyReportSchema = z
  .object({
    from: BusinessDate,
    to: BusinessDate,
    timeZone: z.string(),
    generatedAt: Instant,
    stepMinutes: z.union([z.literal(60), z.literal(15)]),
    /** The owner's labor target (locations.settings.reportTargets.laborTargetBps; Q-129: 26%). */
    laborTargetBps: z.number().int().min(0).max(10_000),
    /** 24 or 96 rows, every slot of the shop's day in order, zeros included. */
    slots: z.array(LaborHourlySlotSchema),
    /**
     * Counted orders with no record of being sent (no slot to put them in). They are in the
     * totals, so the totals still equal the daily report.
     */
    untimed: z.object({ orders: Count, netSalesCents: Cents }).strict(),
    /** The whole range; equals `GET /v1/reports/labor` totals for the same dates. */
    totals: z.object(SlotFigures).strict(),
    /** Who worked in the range without a pay rate. */
    missingRates: z.array(z.string()),
    /** Shifts still clocked in: counted up to now. */
    openShifts: z.array(z.object({ name: z.string(), since: Instant }).strict()),
    /** How overtime and double time are placed in the slots, in words. */
    rule: z.string(),
    /** What labor cost leaves out, in words. */
    excludes: z.string(),
  })
  .strict();
export type LaborHourlyReport = z.infer<typeof LaborHourlyReportSchema>;

/** CSV: GET /v1/reports/labor/hourly/slots.csv?from&to&step. */
export const LABOR_HOURLY_CSV = ['slots'] as const;

// ---- scheduled against actual ----------------------------------------------------------

export const LaborScheduleStatusSchema = z.enum([
  /** Planned and clocked in. */
  'PLANNED_AND_WORKED',
  /** Worked with no published shift that day. */
  'UNPLANNED',
  /** Planned, the planned start has passed, and no time was clocked that day. */
  'NOT_CLOCKED_IN',
  /** Planned, not clocked yet, and the planned start is still ahead. */
  'UPCOMING',
]);
export type LaborScheduleStatus = z.infer<typeof LaborScheduleStatusSchema>;

export const LaborScheduleRowSchema = z
  .object({
    date: BusinessDate,
    employee: PersonSchema,
    /** Published planned shifts' length on this business day (split at the cutoff). */
    plannedMinutes: Minutes,
    /** Time-clock minutes worked on this business day (meal breaks are not work). */
    workedMinutes: Minutes,
    /** workedMinutes − plannedMinutes. */
    differenceMinutes: SignedMinutes,
    status: LaborScheduleStatusSchema,
  })
  .strict();
export type LaborScheduleRow = z.infer<typeof LaborScheduleRowSchema>;

const ScheduleFigures = {
  plannedMinutes: Minutes,
  workedMinutes: Minutes,
  differenceMinutes: SignedMinutes,
};

export const LaborScheduleReportSchema = z
  .object({
    from: BusinessDate,
    to: BusinessDate,
    timeZone: z.string(),
    generatedAt: Instant,
    /** One row per business day and person with planned or worked time, by date then name. */
    rows: z.array(LaborScheduleRowSchema),
    /** Every date in the range, zeros included. */
    days: z.array(z.object({ date: BusinessDate, ...ScheduleFigures }).strict()),
    totals: z
      .object({
        ...ScheduleFigures,
        /** Rows UNPLANNED. */
        unplanned: Count,
        /** Rows NOT_CLOCKED_IN. */
        notClockedIn: Count,
      })
      .strict(),
  })
  .strict();
export type LaborScheduleReport = z.infer<typeof LaborScheduleReportSchema>;

/** CSV: GET /v1/reports/labor/schedule/<people|days>.csv?from&to. */
export const LABOR_SCHEDULE_CSV = ['people', 'days'] as const;

// ---- this week's overtime ----------------------------------------------------------------

export const LaborOvertimeQuerySchema = z.object({ week: BusinessDate }).strict();
export type LaborOvertimeQuery = z.infer<typeof LaborOvertimeQuerySchema>;

export const LaborHoursSchema = z
  .object({
    workedMinutes: Minutes,
    regularMinutes: Minutes,
    overtimeMinutes: Minutes,
    doubleTimeMinutes: Minutes,
  })
  .strict();
export type LaborHours = z.infer<typeof LaborHoursSchema>;

export const LaborOvertimePersonSchema = z
  .object({
    employee: PersonSchema,
    /** Clocked in now: the open shift is counted up to now. */
    clockedIn: z.boolean(),
    /** Worked this workweek up to now, split as payroll would split it. */
    soFar: LaborHoursSchema,
    /** Published planned time still ahead in this workweek, in minutes. */
    plannedRemainingMinutes: Minutes,
    /** soFar plus the plan's remaining shifts, split again over the whole week. */
    projected: LaborHoursSchema,
  })
  .strict();
export type LaborOvertimePerson = z.infer<typeof LaborOvertimePersonSchema>;

export const LaborOvertimeReportSchema = z
  .object({
    weekStart: BusinessDate,
    weekEnd: BusinessDate,
    timeZone: z.string(),
    /** "Now": the moment the figures are counted to. */
    asOf: Instant,
    /** Everyone active, and anyone who worked or is planned this week, by name. */
    people: z.array(LaborOvertimePersonSchema),
    totals: z
      .object({
        soFar: LaborHoursSchema,
        plannedRemainingMinutes: Minutes,
        projected: LaborHoursSchema,
      })
      .strict(),
  })
  .strict();
export type LaborOvertimeReport = z.infer<typeof LaborOvertimeReportSchema>;

/** CSV: GET /v1/reports/labor/overtime/people.csv?week. */
export const LABOR_OVERTIME_CSV = ['people'] as const;

// ---- time-punch edits --------------------------------------------------------------------

export const TimeEditPunchSchema = z
  .object({
    clockInAt: Instant,
    clockOutAt: Instant.nullable(),
    breaks: z.array(
      z
        .object({ kind: z.enum(['MEAL', 'REST']), startAt: Instant, endAt: Instant.nullable() })
        .strict(),
    ),
  })
  .strict();
export type TimeEditPunch = z.infer<typeof TimeEditPunchSchema>;

export const TimeEditRowSchema = z
  .object({
    id: z.uuid(),
    /** When the edit was saved. */
    at: Instant,
    /**
     * APPROVED: saved. REFUSED is reserved for a request-and-approve flow; today a manager's
     * fix is saved at once and a refused one (a stale revision, an overlap) is not recorded.
     */
    status: z.enum(['APPROVED', 'REFUSED']),
    /** ADDED: a shift someone forgot to punch. CHANGED: a recorded shift fixed. */
    kind: z.enum(['ADDED', 'CHANGED']),
    shiftId: z.uuid(),
    /** Whose shift it is. */
    employee: PersonSchema,
    /** Who asked for the edit (today the manager who made it). */
    requestedBy: PersonSchema,
    /** Who approved it (today the same manager); null when refused. */
    approvedBy: PersonSchema.nullable(),
    reason: z.string(),
    /** The shift before (null for ADDED). */
    before: TimeEditPunchSchema.nullable(),
    /** The shift after. */
    after: TimeEditPunchSchema.nullable(),
  })
  .strict();
export type TimeEditRow = z.infer<typeof TimeEditRowSchema>;

export const TimeEditsReportSchema = z
  .object({
    from: BusinessDate,
    to: BusinessDate,
    timeZone: z.string(),
    generatedAt: Instant,
    /** Edits saved in the range (by when they were saved, business days), newest first. */
    edits: z.array(TimeEditRowSchema),
  })
  .strict();
export type TimeEditsReport = z.infer<typeof TimeEditsReportSchema>;

/** CSV: GET /v1/reports/time-edits/edits.csv?from&to. */
export const TIME_EDITS_CSV = ['edits'] as const;
