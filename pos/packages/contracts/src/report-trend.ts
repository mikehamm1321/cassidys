import { z } from 'zod';
import { ComparedReportQuerySchema, ReportCompareSchema } from './report-summary';

const BusinessDateSchema = z.iso.date();

/**
 * Wave 10 trend report (GET /v1/reports/trend?from&to, REPORTS_VIEW): how sales move day by
 * day against the same number of days just before, what kinds of food sell, and when the
 * shop is busy. Counted as the sales report counts: orders with a business date in the
 * range that are not drafts or cancelled. Gross is before discounts; net is gross minus
 * discounts, before tax and fees. Money in integer cents, shares in basis points.
 */
export const TrendReportQuerySchema = ComparedReportQuerySchema;
export type TrendReportQuery = z.infer<typeof TrendReportQuerySchema>;

const Cents = z.number().int();
const Count = z.number().int().min(0);
const Bps = z.number().int();

/**
 * Wave R1 (Q-128): refunds given on the date (or the range's dates), whatever day the order
 * was sold, and net minus them, as the sales report counts them. The hub always sends them;
 * optional so a client made before them still reads.
 */
const RefundFields = {
  refundCount: Count.optional(),
  refundCents: Cents.optional(),
  netAfterRefundsCents: Cents.optional(),
  /**
   * RPT-R56: on the dates compared with, when they are an average of weeks (weekday4), the
   * counts as tenths (rounded half up; 10.3 orders is 103). `orders` and `refundCount` are
   * then those averages rounded half up to whole numbers.
   */
  ordersTenths: Count.optional(),
  refundCountTenths: Count.optional(),
};

/** A range's totals; for the chosen dates they equal the sales report's totals. */
export const TrendTotalsSchema = z
  .object({
    orders: Count,
    grossCents: Cents,
    discountCents: Cents,
    netCents: Cents,
    ...RefundFields,
  })
  .strict();
export type TrendTotals = z.infer<typeof TrendTotalsSchema>;

/** One business date; days without orders are listed with zeros. */
export const TrendDaySchema = z
  .object({
    date: BusinessDateSchema,
    orders: Count,
    netCents: Cents,
    ...RefundFields,
    /**
     * RPT-R56: the chosen dates only, when they are 14 days or more. The rolling 7-day
     * average of net sales: this day's and the 6 days before it (days before the range
     * included, a day with no orders as 0), divided by 7 and rounded half up to the cent.
     */
    rolling7NetCents: Cents.optional(),
  })
  .strict();
export type TrendDay = z.infer<typeof TrendDaySchema>;

export const TrendRangeSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    totals: TrendTotalsSchema,
    /** Every date from `from` to `to`, in order. */
    days: z.array(TrendDaySchema),
  })
  .strict();
export type TrendRange = z.infer<typeof TrendRangeSchema>;

/**
 * Sales by menu category, with each line's net allocated as the product mix does
 * (line total minus its share of discounts), so the categories add up to the net sales.
 * A line whose item is missing from the menu version the order was priced on is "Other"
 * (`categoryId` null).
 */
export const TrendCategorySchema = z
  .object({
    categoryId: z.string().nullable(),
    name: z.string(),
    quantity: Count,
    netCents: Cents,
    /** Share of the range's net sales. */
    shareBps: Bps,
  })
  .strict();
export type TrendCategory = z.infer<typeof TrendCategorySchema>;

/** Pizzas by size (the size's name on the order line). */
export const TrendSizeSchema = z
  .object({
    name: z.string(),
    quantity: Count,
    netCents: Cents,
    /** Share of the net sales of pizzas. */
    shareBps: Bps,
  })
  .strict();
export type TrendSize = z.infer<typeof TrendSizeSchema>;

/**
 * A topping on pizzas: a modifier in a topping group (`portionable` in the menu version the
 * order was priced on). Crust, sauce, cheese amount and other single-choice groups, their
 * defaults included, are left out, as is a modifier whose group cannot be found. Times are
 * portion-weighted as the ProfitPlus export does
 * (a half is 0.5, a third 0.333, a quarter 0.25, times the line's quantity), in hundredths:
 * 250 is 2.5 times. Removed toppings ("No onions") do not count. A specialty's recipe
 * toppings count unless taken off; `includedHundredths` is how much of the count came that
 * way. `chargedCents` is what the order lines charged for it before discounts (recipe
 * toppings are in the pizza's price, so 0).
 */
export const TrendToppingSchema = z
  .object({
    modifierId: z.string(),
    name: z.string(),
    timesHundredths: Count,
    includedHundredths: Count,
    chargedCents: Cents,
  })
  .strict();
export type TrendTopping = z.infer<typeof TrendToppingSchema>;

/** Orders sent in one weekday (0 Sunday … 6 Saturday) and hour, in the shop's time zone. */
export const TrendBusyCellSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    hour: z.number().int().min(0).max(23),
    orders: Count,
    netCents: Cents,
  })
  .strict();
export type TrendBusyCell = z.infer<typeof TrendBusyCellSchema>;

export const TrendReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    totals: TrendTotalsSchema,
    days: z.array(TrendDaySchema),
    /**
     * The same number of days, ending the day before `from`. RPT-R56: with another
     * comparison (`compare`), the dates compared with, a day for each chosen day in order:
     * lastYear the same weekdays 52 weeks back; weekday4 the nearest of the 4 weeks, each
     * day (and the totals) the average of the weeks used.
     */
    previous: TrendRangeSchema,
    /** RPT-R56: what `previous` is. The hub always sends it. */
    compare: ReportCompareSchema.optional(),
    /** Highest net first. */
    categories: z.array(TrendCategorySchema),
    /** Highest net first. */
    sizes: z.array(TrendSizeSchema),
    /** The 20 most ordered, most first. */
    toppings: z.array(TrendToppingSchema).max(20),
    /** Only the weekday and hour pairs that had orders, by weekday then hour. */
    busy: z.array(TrendBusyCellSchema),
  })
  .strict();
export type TrendReport = z.infer<typeof TrendReportSchema>;
