import { z } from 'zod';

/**
 * RPT-S4 (owner, 2026-12-01, answering the float half of Q-40): the register's till, as on
 * SelbySoft's business summary. For each business day a manager records:
 * - **Opening till**: the cash the register started the day with (its float);
 * - **Closing till**: the cash left in the register for the next day, after the takings are
 *   taken out for the bank.
 * **Difference** is closing minus opening: positive when more was left in the register than it
 * started with. Both are counts typed by a manager, not worked out by the POS; either may be
 * typed first (the opening in the morning, the closing at night) and changed until the day is
 * closed. Once the day is closed its till never changes, like the close itself.
 *
 * The opening is suggested from the last earlier day's closing till (the cash left in the
 * register is the next day's float). Money in integer cents.
 */

/** Refused as a likely typo (owner question Q-138; SelbySoft's float was $200.00). */
export const TILL_MAX_CENTS = 500_000;
const TillCents = z.number().int().min(0).max(TILL_MAX_CENTS);

/** PUT /v1/business-days/till (DAY_CLOSE and REPORTS_VIEW, as closing the day). */
export const SaveTillRequestSchema = z
  .object({
    businessDate: z.iso.date(),
    /** Null: not counted (yet). */
    openingCents: TillCents.nullable(),
    closingCents: TillCents.nullable(),
    /** The version the manager saw: 0 when nothing was saved yet. Another save first is refused. */
    expectedVersion: z.number().int().min(0),
  })
  .strict()
  .refine(
    (r) => r.openingCents !== null || r.closingCents !== null,
    'Type the opening till, the closing till or both',
  );
export type SaveTillRequest = z.infer<typeof SaveTillRequestSchema>;

/** One day's till as saved. */
export const TillSchema = z
  .object({
    businessDate: z.iso.date(),
    openingCents: TillCents.nullable(),
    closingCents: TillCents.nullable(),
    /** Closing minus opening; null until both are typed. */
    differenceCents: z.number().int().nullable(),
    version: z.number().int().min(1),
    updatedAt: z.iso.datetime(),
    updatedByName: z.string().min(1),
  })
  .strict();
export type Till = z.infer<typeof TillSchema>;

/** What the day's close shows: the till saved, and the opening suggested when none is. */
export const TillViewSchema = z
  .object({
    saved: TillSchema.nullable(),
    /** The closing till of the last earlier day that has one; null when there is none. */
    suggestedOpeningCents: TillCents.nullable(),
    suggestedFrom: z.iso.date().nullable(),
  })
  .strict();
export type TillView = z.infer<typeof TillViewSchema>;

/** GET /v1/reports/till?from&to (REPORTS_VIEW, at most 366 days). */
export const TillReportQuerySchema = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
export type TillReportQuery = z.infer<typeof TillReportQuerySchema>;

export const TillReportDaySchema = TillSchema.omit({ version: true }).extend({
  /** Whether the business day is closed (its till can no longer change). */
  closed: z.boolean(),
});
export type TillReportDay = z.infer<typeof TillReportDaySchema>;

export const TillReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** Each business day with a till saved, oldest first. Days with none are not listed. */
    days: z.array(TillReportDaySchema),
    /** The days in the range with no till saved (closed or not), oldest first, at most 366. */
    missing: z.array(z.iso.date()),
    /** The sum of the differences of the days with both tills. */
    differenceCents: z.number().int(),
  })
  .strict();
export type TillReport = z.infer<typeof TillReportSchema>;
