import { z } from 'zod';
import { FulfillmentTypeSchema } from './menu';

/**
 * RPT-S3 (owner, 2026-12-01): the hour-by-hour report, as SelbySoft's "Time Period" report.
 *
 * GET /v1/reports/hourly?from&to (REPORTS_VIEW, at most 366 days, one read-only snapshot).
 * Counted orders (the one definition, `reports/counted.ts`) by the hour each was **sent** (its
 * first OrderSubmitted, in the shop's time zone), exactly as the sales report's hourly section
 * finds it, so the hours add up to it. Each hour is split into its first and second half
 * (minutes 0 to 29, 30 to 59). Inside the hour:
 * - menu groups by order type: units (line quantities) and net (the lines' net, after their
 *   share of discounts), the menu group found as the business summary finds it (the menu
 *   version the order was priced on; "Other" for an item missing from it), so each group's
 *   hours add up to the summary's group;
 * - tickets by order type: orders and their net.
 * Hours with no orders are left out; the hours run in the order of the shop's day, from the
 * 4 AM cutoff. A range adds every date's same hour together. Money in integer cents, shares in
 * basis points. A counted order with no record of being sent is in `untimed`, never an hour.
 */
export const HourlyReportQuerySchema = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
export type HourlyReportQuery = z.infer<typeof HourlyReportQuerySchema>;

/** The CSV files: GET /v1/reports/hourly/<section>.csv?from&to. */
export const HourlyReportSectionSchema = z.enum(['groups', 'tickets']);
export type HourlyReportSection = z.infer<typeof HourlyReportSectionSchema>;

const Cents = z.number().int();
const Count = z.number().int().min(0);
const Bps = z.number().int();

/** A half hour's units and net (a group) or orders and net (tickets). */
export const HourlyHalfSchema = z.object({ count: Count, netCents: Cents }).strict();
export type HourlyHalf = z.infer<typeof HourlyHalfSchema>;

/** One menu group's sales of one order type in one hour. */
export const HourlyGroupRowSchema = z
  .object({
    categoryId: z.string().nullable(),
    name: z.string(),
    fulfillmentType: FulfillmentTypeSchema,
    units: Count,
    netCents: Cents,
    /** Share of all the units of this group over the whole range (SelbySoft's "%TotQty"). */
    unitShareBps: Bps,
    first: HourlyHalfSchema,
    second: HourlyHalfSchema,
  })
  .strict();
export type HourlyGroupRow = z.infer<typeof HourlyGroupRowSchema>;

/** One order type's tickets in one hour. */
export const HourlyTicketRowSchema = z
  .object({
    fulfillmentType: FulfillmentTypeSchema,
    orders: Count,
    netCents: Cents,
    /** Net per order, rounded half up; 0 with none. */
    averageCents: Cents,
    first: HourlyHalfSchema,
    second: HourlyHalfSchema,
  })
  .strict();
export type HourlyTicketRow = z.infer<typeof HourlyTicketRowSchema>;

export const HourlyHourSchema = z
  .object({
    /** The local hour, 0 to 23. */
    hour: z.number().int().min(0).max(23),
    orders: Count,
    netCents: Cents,
    /** Share of the range's net sales. */
    shareBps: Bps,
    first: HourlyHalfSchema,
    second: HourlyHalfSchema,
    /** By menu group (largest net of the group in the hour first), then pickup, delivery, dine-in. */
    groups: z.array(HourlyGroupRowSchema),
    /** Pickup, delivery, dine-in, then catering; a type with no orders in the hour is left out. */
    tickets: z.array(HourlyTicketRowSchema),
  })
  .strict();
export type HourlyHour = z.infer<typeof HourlyHourSchema>;

export const HourlyReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** Every counted order, the untimed ones included: equal to the sales report's. */
    totals: z.object({ orders: Count, netCents: Cents }).strict(),
    hours: z.array(HourlyHourSchema),
    untimed: z.object({ orders: Count, netCents: Cents }).strict(),
  })
  .strict();
export type HourlyReport = z.infer<typeof HourlyReportSchema>;
