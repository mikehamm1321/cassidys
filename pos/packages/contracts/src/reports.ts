import { z } from 'zod';
import { PricingContextSchema } from './cart';
import { AdjustmentSchema } from './quote';

/**
 * M9-T07 sales reports. Counted: orders sent to the kitchen on the business dates asked
 * for (a business day runs to the shop's cutoff, 4 AM), not drafts and not cancelled
 * orders. Gross is the line totals before discounts; net is gross minus discounts, before
 * tax and fees. All money is integer cents.
 */

const BusinessDateSchema = z.iso.date();

/** GET /v1/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD (REPORTS_VIEW), at most 366 days. */
export const SalesReportQuerySchema = z
  .object({ from: BusinessDateSchema, to: BusinessDateSchema })
  .strict();
export type SalesReportQuery = z.infer<typeof SalesReportQuerySchema>;

/** The CSV sections: GET /v1/reports/sales/<section>.csv?from&to. */
export const SalesReportSectionSchema = z.enum(['product-mix', 'discounts', 'hourly', 'channels']);
export type SalesReportSection = z.infer<typeof SalesReportSectionSchema>;

const Cents = z.number().int();
const Count = z.number().int().min(0);

/**
 * Wave R1 (Q-128): `refundCount` and `refundCents` are the refunds given on these business
 * dates (recorded refunds and confirmed card refunds, never a test card), whatever day the
 * order was sold, as the daily close and the journal date them. `netAfterRefundsCents` is
 * net minus those refunds. Net, gross, discounts, tax, fees and total keep their meaning
 * (refunds are not taken off them). The hub always sends the three; optional only so a
 * client or fixture made before them still reads.
 */
export const SalesTotalsSchema = z
  .object({
    orders: Count,
    grossCents: Cents,
    discountCents: Cents,
    netCents: Cents,
    taxCents: Cents,
    feeCents: Cents,
    totalCents: Cents,
    refundCount: Count.optional(),
    refundCents: Cents.optional(),
    netAfterRefundsCents: Cents.optional(),
  })
  .strict();

/** One item and size (a split pizza is its own row: "½ Combination / ½ Hawaiian"). */
export const ProductMixRowSchema = z
  .object({
    itemId: z.string(),
    itemName: z.string(),
    variantId: z.string(),
    variantName: z.string(),
    quantity: Count,
    grossCents: Cents,
    discountCents: Cents,
    netCents: Cents,
    /** Share of net sales in basis points (8811 = 88.11%). */
    shareBps: z.number().int(),
  })
  .strict();

export const DiscountRowSchema = z
  .object({
    kind: AdjustmentSchema.shape.kind,
    label: z.string(),
    /** Times applied, and the orders it was on. */
    uses: Count,
    orders: Count,
    /** Total given away (positive). */
    cents: Cents,
  })
  .strict();

export const HourRowSchema = z
  .object({
    /** Hour of the day the order was sent, 0–23, in the shop's time zone. */
    hour: z.number().int().min(0).max(23),
    orders: Count,
    netCents: Cents,
  })
  .strict();

export const ChannelRowSchema = z
  .object({
    channel: PricingContextSchema.shape.channel,
    fulfillmentType: PricingContextSchema.shape.fulfillmentType,
    orders: Count,
    netCents: Cents,
    /** Net per order, rounded half up. */
    averageCents: Cents,
  })
  .strict();

export const SalesReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    totals: SalesTotalsSchema,
    /** Best sellers (by net) first. */
    productMix: z.array(ProductMixRowSchema),
    /** Largest first. */
    discounts: z.array(DiscountRowSchema),
    /** All 24 hours, 0 to 23. */
    hourly: z.array(HourRowSchema).length(24),
    /** Largest net first. */
    channels: z.array(ChannelRowSchema),
  })
  .strict();
export type SalesReport = z.infer<typeof SalesReportSchema>;
export type ProductMixRow = z.infer<typeof ProductMixRowSchema>;
export type DiscountRow = z.infer<typeof DiscountRowSchema>;
export type HourRow = z.infer<typeof HourRowSchema>;
export type ChannelRow = z.infer<typeof ChannelRowSchema>;
export type SalesTotals = z.infer<typeof SalesTotalsSchema>;

/**
 * M9-T09 labor report: GET /v1/reports/labor?from&to (PAY_RATES_MANAGE: the owner, by
 * default; Q-45), at most 62 days. Labor is time-clock hours at each person's pay rate
 * (overtime 1.5×, double time 2×, per the California defaults); sales are the same net
 * sales as the sales report.
 */
export const LaborReportDaySchema = z
  .object({
    date: BusinessDateSchema,
    workedMinutes: Count,
    laborCents: Count,
    netSalesCents: Cents,
    /** Labor as a share of net sales, basis points; null with no sales. */
    laborBps: z.number().int().nullable(),
    /** Minutes worked by people with no pay rate: not in laborCents. */
    unpricedMinutes: Count,
    missingRates: z.array(z.string()),
  })
  .strict();

export const LaborReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    days: z.array(LaborReportDaySchema),
    totals: LaborReportDaySchema.omit({ date: true }),
    /** Shifts still clocked in: costed up to now, so a forgotten clock-out shows here. */
    openShifts: z.array(
      z.object({ name: z.string(), since: z.iso.datetime({ offset: true }) }).strict(),
    ),
    /** What labor cost leaves out, in words. */
    excludes: z.string(),
  })
  .strict();
export type LaborReport = z.infer<typeof LaborReportSchema>;
export type LaborReportDay = z.infer<typeof LaborReportDaySchema>;
