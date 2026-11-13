import { z } from 'zod';
import { SalesReportQuerySchema } from './reports';
import { ReportComparisonSchema } from './report-summary';

/**
 * Wave 10: the customers report. GET /v1/reports/customers?from=YYYY-MM-DD&to=YYYY-MM-DD
 * (REPORTS_VIEW and CUSTOMER_VIEW, at most 366 days). Orders are counted as the sales
 * report counts them: a business date in the range, not a draft, not cancelled; net is
 * line totals minus discounts, before tax and fees.
 *
 * Privacy (docs/security/PRIVACY.md): a customer is known only through the order's own
 * customer record (orders.customer_id), never matched by phone or name. Erased customers
 * have no record any more and are counted with the orders that have no customer. Each
 * named customer carries only an id, the name, order counts, net sales and a date: no
 * phone, address, email, notes or flags.
 */

export const CustomersReportQuerySchema = SalesReportQuerySchema;
export type CustomersReportQuery = z.infer<typeof CustomersReportQuerySchema>;

const Cents = z.number().int();
const Count = z.number().int().nonnegative();
const BusinessDate = z.iso.date();

export const CustomersReportSummarySchema = z
  .object({
    /** Counted orders in the range that have a customer record, and their net sales. */
    knownOrders: Count,
    knownNetCents: Cents,
    /** Counted orders with no customer record (walk-ins, web or AI callers, erased). */
    otherOrders: Count,
    otherNetCents: Cents,
    /** Known customers with at least one counted order in the range. */
    customers: Count,
    /** Of those: their first counted order ever is inside the range. */
    newCustomers: Count,
    /** Of those: they had a counted order before `from`. */
    returningCustomers: Count,
    /** returningCustomers / customers in basis points; null with no known customers. */
    repeatRateBps: Count.nullable(),
    /** knownOrders / customers in hundredths (250 = 2.50 orders each); null with none. */
    ordersPerCustomerHundredths: Count.nullable(),
    /** Average net per known-customer order, and per other order; null with no orders. */
    knownAverageCents: Cents.nullable(),
    otherAverageCents: Cents.nullable(),
  })
  .strict();
export type CustomersReportSummary = z.infer<typeof CustomersReportSummarySchema>;

/** One of the best customers in the range. */
export const CustomersReportTopRowSchema = z
  .object({
    customerId: z.uuid(),
    name: z.string(),
    orders: Count,
    netCents: Cents,
    lastOrderDate: BusinessDate,
  })
  .strict();
export type CustomersReportTopRow = z.infer<typeof CustomersReportTopRowSchema>;

/** Known customers by how many counted orders they placed in the range. */
export const CustomersReportFrequencySchema = z
  .object({ once: Count, twice: Count, threeToFour: Count, fivePlus: Count })
  .strict();
export type CustomersReportFrequency = z.infer<typeof CustomersReportFrequencySchema>;

/** A regular who stopped: 2+ orders in the 90 days before `from`, none in the range. */
export const CustomersReportLapsedRowSchema = z
  .object({
    customerId: z.uuid(),
    name: z.string(),
    /** Counted orders in the 90 days before `from`. */
    ordersBefore: Count,
    /** Their last counted order before `from`. */
    lastOrderDate: BusinessDate,
  })
  .strict();
export type CustomersReportLapsedRow = z.infer<typeof CustomersReportLapsedRowSchema>;

export const CustomersReportLapsedSchema = z
  .object({
    /** How many regulars stopped (all of them, not only the rows below). */
    count: Count,
    /** Up to 20, by their net sales in the 90 days before (ties by name, then id). */
    customers: z.array(CustomersReportLapsedRowSchema).max(20),
  })
  .strict();
export type CustomersReportLapsed = z.infer<typeof CustomersReportLapsedSchema>;

/** Ranges shorter than this have no lapsed list (too short to say someone stopped). */
export const CUSTOMERS_REPORT_LAPSED_MIN_DAYS = 14;
/** How far before `from` a regular is looked for. */
export const CUSTOMERS_REPORT_LAPSED_LOOKBACK_DAYS = 90;
/** Rows in the best-customers and stopped-ordering lists. */
export const CUSTOMERS_REPORT_LIST_SIZE = 20;

export const CustomersReportSchema = z
  .object({
    from: BusinessDate,
    to: BusinessDate,
    generatedAt: z.iso.datetime({ offset: true }),
    summary: CustomersReportSummarySchema,
    /** Up to 20 by net sales in the range (ties by name, then id). */
    top: z.array(CustomersReportTopRowSchema).max(20),
    frequency: CustomersReportFrequencySchema,
    /** Null when the range is shorter than 14 days. */
    lapsed: CustomersReportLapsedSchema.nullable(),
    /** Wave 16 (w53): the headline figures against the days before. */
    comparison: ReportComparisonSchema.optional(),
  })
  .strict();
export type CustomersReport = z.infer<typeof CustomersReportSchema>;
