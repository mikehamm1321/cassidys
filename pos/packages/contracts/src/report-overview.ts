import { z } from 'zod';
import { SummaryChangeSchema } from './report-summary';

/**
 * RPT-O (reporting audit 2026-11-29, G9 and wave R2 item 2): the Overview,
 * GET /v1/reports/overview?from&to (REPORTS_VIEW), at most 366 days, one read-only snapshot.
 *
 * The few headline figures and a "Needs a look" list from fixed rules. Nothing is counted a
 * new way: the figures are the summary's, the service report's, the exceptions report's and
 * the labor hourly report's own, read in the same snapshot. The one exception is the late
 * delivery count, which the service report gives only at 45 minutes: it is counted from the
 * very rows the service report times (a test holds the two together at 45). The rules only
 * compare those figures with thresholds; they work out no money of their own. No AI.
 *
 * The labor parts (`labor`, and the two labor rules) are the owner's (PAY_RATES_MANAGE, Q-45):
 * for anyone else they are absent, not empty.
 *
 * Money is integer cents, shares basis points (2600 = 26%), times whole seconds.
 */

/** The report tabs an item can open (`?tab=` on the Reports view; tabs.ts in the admin). */
export const OverviewTabSchema = z.enum([
  'sales',
  'menu',
  'labor',
  'delivery',
  'kitchen',
  'loss',
  'customers',
  'money',
]);
export type OverviewTab = z.infer<typeof OverviewTabSchema>;

/** The fixed rules, in the order the list shows them. */
export const OverviewRuleIdSchema = z.enum([
  /** Labor % for the dates above the owner's target (owner only). */
  'labor-above-target',
  /** Hours of the day whose labor % was above the target (owner only, labor hourly report). */
  'labor-hours-above-target',
  /** Late deliveries (door to door over the setting) above 10% of deliveries. */
  'late-deliveries',
  /** The kitchen's 9-in-10 time over 25 minutes. */
  'kitchen-slow',
  /** Discounts above 10% of gross sales. */
  'discounts-high',
  /** Refunds up by at least 50% on the days before, and at least 3. */
  'refunds-up',
  /** Orders cancelled after the sale up by at least 50% on the days before, and at least 3. */
  'cancelled-after-sale-up',
  /** An employee the exceptions report marks "above usual" for a kind (to review). */
  'exception-above-usual',
  /** Net sales down more than 15% on the days before. */
  'net-sales-down',
]);
export type OverviewRuleId = z.infer<typeof OverviewRuleIdSchema>;

/** A figure or threshold with its unit. */
export const OverviewMeasureSchema = z
  .object({
    value: z.number().int(),
    unit: z.enum([
      /** Basis points of a share (1000 = 10%). */
      'BPS',
      'SECONDS',
      'COUNT',
      /** Events per 100 orders, in hundredths (750 = 7.50). */
      'PER_100_ORDERS_HUNDREDTHS',
    ]),
  })
  .strict();
export type OverviewMeasure = z.infer<typeof OverviewMeasureSchema>;

export const OverviewItemSchema = z
  .object({
    rule: OverviewRuleIdSchema,
    /** Unique in the list: the rule, and for a per-person rule the person and kind. */
    key: z.string().min(1),
    /** A plain sentence to show as it is. */
    sentence: z.string().min(1),
    figure: OverviewMeasureSchema,
    threshold: OverviewMeasureSchema,
    /** The tab that shows the figures behind it. */
    tab: OverviewTabSchema,
  })
  .strict();
export type OverviewItem = z.infer<typeof OverviewItemSchema>;

const Count = z.number().int().min(0);
const Seconds = z.number().int().min(0);
const Bps = z.number().int();

/** Late deliveries: door to door (sent to the kitchen to delivered) over `thresholdMinutes`. */
export const OverviewLateSchema = z
  .object({
    /** The setting (reportTargets.lateDeliveryMinutes; Q-130: 45). */
    thresholdMinutes: z.number().int().min(10).max(180),
    /** Delivery orders marked delivered (the service report's count). */
    deliveries: Count,
    late: Count,
    /** late / deliveries, half up; null with no deliveries. */
    lateBps: Bps.nullable(),
    /** Late deliveries against the days before. */
    change: SummaryChangeSchema,
  })
  .strict();
export type OverviewLate = z.infer<typeof OverviewLateSchema>;

/** The kitchen: sent to Ready (the service report's). */
export const OverviewKitchenSchema = z
  .object({
    orders: Count,
    p90Seconds: Seconds.nullable(),
    /** The 9-in-10 time against the days before; null when either side had none measured. */
    change: SummaryChangeSchema.nullable(),
  })
  .strict();
export type OverviewKitchen = z.infer<typeof OverviewKitchenSchema>;

/** The most days the labor parts cover, as the labor reports (GET /v1/reports/labor/hourly). */
export const OVERVIEW_LABOR_MAX_DAYS = 62;

/** Labor against the target (owner only). */
export const OverviewLaborSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('MEASURED'),
      /** Labor / net sales for the dates (the labor hourly report's totals); null with no sales. */
      laborBps: Bps.nullable(),
      /** The setting (reportTargets.laborTargetBps; Q-129: 2600). */
      targetBps: z.number().int().min(0).max(10_000),
      /** Who worked without a pay rate (their minutes are not in the labor %). */
      missingRates: z.array(z.string()),
      /** Shifts still clocked in, counted up to now. */
      openShifts: Count,
    })
    .strict(),
  z
    .object({
      /** The dates are longer than the labor reports cover: no labor figures. */
      status: z.literal('RANGE_TOO_LONG'),
      maxDays: z.number().int().min(1),
      targetBps: z.number().int().min(0).max(10_000),
    })
    .strict(),
]);
export type OverviewLabor = z.infer<typeof OverviewLaborSchema>;

export const OverviewReportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    /** The same number of days just before (the summary's comparison). */
    previous: z.object({ from: z.iso.date(), to: z.iso.date() }).strict(),
    /** False when the days before had no counted orders (no change to show). */
    hadPreviousSales: z.boolean(),
    netSales: SummaryChangeSchema,
    orders: SummaryChangeSchema,
    averageTicket: SummaryChangeSchema,
    /** Null when the dates have no delivery orders (the service report's rule). */
    lateDeliveries: OverviewLateSchema.nullable(),
    kitchen: OverviewKitchenSchema,
    /** Owner only (PAY_RATES_MANAGE); absent for anyone else. */
    labor: OverviewLaborSchema.optional(),
    /** In the rules' order; empty when nothing needs a look. */
    needsALook: z.array(OverviewItemSchema),
  })
  .strict();
export type OverviewReport = z.infer<typeof OverviewReportSchema>;
