import { z } from 'zod';

/**
 * M9-T11 staffing suggestions for the Schedule tab. A plain calculation from the shop's own
 * past orders: for each hour of each day being planned, how many orders came in on the same
 * weekday in past weeks, how many people that suggests, and how many are planned. The
 * manager reads it and decides; nothing here ever adds, changes or publishes a shift. Only
 * counts: no names, no pay rates, no wage cost.
 */
const LocalDate = z.iso.date();

/** The key in `locations.settings` that holds these settings. */
export const STAFFING_SETTINGS_KEY = 'staffing';

/**
 * Owner-controlled settings, kept in `locations.settings.staffing`. Every field has a
 * default, so a missing or partly filled object still works (a settings screen can be
 * added later; until then the defaults apply).
 */
export const StaffingSettingsSchema = z
  .object({
    /** How many orders one person can handle in an hour. */
    ordersPerPersonHour: z.number().int().min(1).max(100).default(8),
    /** The fewest people suggested for any hour the shop is open. */
    minimumStaff: z.number().int().min(0).max(20).default(2),
    /** How many past weeks of the same weekday are looked at. */
    weeksOfHistory: z.number().int().min(1).max(26).default(6),
  })
  .strict();
export type StaffingSettings = z.infer<typeof StaffingSettingsSchema>;

export const DEFAULT_STAFFING_SETTINGS: StaffingSettings = {
  ordersPerPersonHour: 8,
  minimumStaff: 2,
  weeksOfHistory: 6,
};

/** With fewer past days with orders than this, nothing is suggested for that weekday. */
export const STAFFING_MIN_HISTORY_DAYS = 3;

export const StaffingHourSchema = z
  .object({
    /** Local clock hour, 0 to 23. */
    hour: z.number().int().min(0).max(23),
    /** The hour falls after midnight but still belongs to this business day. */
    afterMidnight: z.boolean(),
    /** Inside the shop's hours (with no hours set: an hour that usually has orders). */
    open: z.boolean(),
    /** The median orders of the past days in this hour; null without enough history. */
    typicalOrders: z.number().int().min(0).nullable(),
    /** Suggested people; 0 while closed; null without enough history. */
    suggested: z.number().int().min(0).nullable(),
    /** People planned (draft or published) for the whole hour. */
    planned: z.number().int().min(0),
    /** People planned for only part of the hour (not counted in `planned`). */
    partlyPlanned: z.number().int().min(0),
    /** planned − suggested: below 0 is short, above 0 is over; null when nothing is suggested. */
    difference: z.number().int().nullable(),
    /** The reason in words and numbers. */
    explanation: z.string(),
  })
  .strict();
export type StaffingHour = z.infer<typeof StaffingHourSchema>;

export const StaffingDaySchema = z
  .object({
    /** The business date being planned. */
    date: LocalDate,
    /** 0 = Sunday … 6 = Saturday. */
    weekday: z.number().int().min(0).max(6),
    enoughHistory: z.boolean(),
    /** How many past same weekdays were looked at (the settings' weeks of history). */
    daysLooked: z.number().int().min(0),
    /** The past days that had orders and were used, newest first. */
    historyDates: z.array(LocalDate),
    /** A line about the whole day, for example why nothing is suggested. */
    note: z.string().nullable(),
    /** All 24 hours, in business-day order (from the day's cutoff hour on). */
    hours: z.array(StaffingHourSchema).length(24),
  })
  .strict();
export type StaffingDay = z.infer<typeof StaffingDaySchema>;

/** GET /v1/shift-plan/weeks/:date/staffing: the workweek holding that date. */
export const StaffingWeekSchema = z
  .object({
    weekStart: LocalDate,
    weekEnd: LocalDate,
    timeZone: z.string(),
    /** The shop's hours are set on the published menu. */
    hoursKnown: z.boolean(),
    settings: StaffingSettingsSchema,
    days: z.array(StaffingDaySchema).length(7),
  })
  .strict();
export type StaffingWeek = z.infer<typeof StaffingWeekSchema>;
