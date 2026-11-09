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

export const SalesTotalsSchema = z
  .object({
    orders: Count,
    grossCents: Cents,
    discountCents: Cents,
    netCents: Cents,
    taxCents: Cents,
    feeCents: Cents,
    totalCents: Cents,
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
