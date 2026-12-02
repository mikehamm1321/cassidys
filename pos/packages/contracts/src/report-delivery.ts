import { z } from 'zod';
import { SalesReportQuerySchema } from './reports';

/**
 * Wave 16 (w53): the delivery report, GET /v1/reports/delivery?from&to (REPORTS_VIEW), at
 * most 366 days. Counted as the sales report counts (docs/specifications/REPORTS.md): orders
 * with a business date in the range that are not drafts or cancelled; a delivery is such an
 * order of type DELIVERY. Net is line totals minus discounts, before tax and fees.
 *
 * Times are the service report's: delivered = the delivery stop the driver marked delivered;
 * on the road = from when that run left to delivered; door to door = from when the order was
 * fired to the kitchen (its first OrderFired) to delivered. Promised = `orders.promised_at`
 * (the estimate given when the order was accepted). On time = delivered at or before the
 * promised time. An order not delivered, or without a promised time, is not measured for
 * that figure and is counted in `notMeasured`, never as on time. Whole seconds; averages are
 * rounded half up; null when nothing was measured. No customer names or addresses. No driver
 * tips (REPORTS.md: the hub cannot tie a tip to a driver truthfully).
 */
export const DeliveryReportQuerySchema = SalesReportQuerySchema;
export type DeliveryReportQuery = z.infer<typeof DeliveryReportQuerySchema>;

/** The CSV files: GET /v1/reports/delivery/<section>.csv?from&to. */
export const DeliveryReportSectionSchema = z.enum([
  'drivers',
  'zones',
  'distances',
  'hours',
  'late',
]);
export type DeliveryReportSection = z.infer<typeof DeliveryReportSectionSchema>;

const BusinessDateSchema = z.iso.date();
const Cents = z.number().int();
const Count = z.number().int().nonnegative();
const Bps = z.number().int();
const Seconds = z.number().int().nonnegative();

/** The late list holds at most this many orders, the most late first. */
export const DELIVERY_LATE_LIST_LIMIT = 100;

export const DeliveryTotalsSchema = z
  .object({
    /** Counted delivery orders. */
    deliveries: Count,
    netCents: Cents,
    /** Share of all net sales in the range. */
    shareBps: Bps,
    /** Net sales of every counted order, for the share. */
    allNetCents: Cents,
    /** Delivery fees (fees of kind DELIVERY) charged on the delivery orders. */
    feeCents: Cents,
    /** Net per delivery, rounded half up; 0 with none. */
    averageCents: Cents,
  })
  .strict();
export type DeliveryTotals = z.infer<typeof DeliveryTotalsSchema>;

/** Promised against delivered. */
export const DeliveryPromiseSchema = z
  .object({
    /** Delivered, with a promised time. */
    measured: Count,
    /** Not delivered (yet), or no promised time. */
    notMeasured: Count,
    onTime: Count,
    late: Count,
    /** On time as a share of measured; null with none measured. */
    onTimeBps: Bps.nullable(),
    /** Average time past the promise of the late ones; null with none late. */
    averageLateSeconds: Seconds.nullable(),
  })
  .strict();
export type DeliveryPromise = z.infer<typeof DeliveryPromiseSchema>;

/** A delivery after its promised time. Order number only: no customer. */
export const DeliveryLateRowSchema = z
  .object({
    orderId: z.uuid(),
    displayNumber: z.number().int().nullable(),
    businessDate: BusinessDateSchema,
    promisedAt: z.iso.datetime({ offset: true }),
    deliveredAt: z.iso.datetime({ offset: true }),
    /** Whole minutes past the promise, rounded up (a minute and a second late is 2). */
    minutesLate: z.number().int().positive(),
  })
  .strict();
export type DeliveryLateRow = z.infer<typeof DeliveryLateRowSchema>;

export const DeliveryDriverRowSchema = z
  .object({
    employeeId: z.uuid(),
    /** Display name only. */
    name: z.string(),
    /** Orders this driver delivered. */
    deliveries: Count,
    /** Trips those deliveries went out on. */
    runs: Count,
    /** Deliveries per trip, in hundredths (1.50 is 150), rounded half up. */
    stopsPerRunHundredths: Count,
    roadAverageSeconds: Seconds.nullable(),
    doorAverageSeconds: Seconds.nullable(),
    /** Of this driver's deliveries with a promised time. */
    measured: Count,
    onTimeBps: Bps.nullable(),
  })
  .strict();
export type DeliveryDriverRow = z.infer<typeof DeliveryDriverRowSchema>;

/** Shared columns of the zone, distance and hour rows. */
const GroupShape = {
  deliveries: Count,
  netCents: Cents,
  /** Delivered with a promised time, and the share of those on time (null with none). */
  measured: Count,
  onTimeBps: Bps.nullable(),
  doorAverageSeconds: Seconds.nullable(),
};

/**
 * The delivery zone recorded with the order (the hub's delivery evidence on the newest
 * revision); `zoneId` null for an order with none recorded.
 */
export const DeliveryZoneRowSchema = z
  .object({ zoneId: z.string().nullable(), name: z.string(), feeCents: Cents, ...GroupShape })
  .strict();
export type DeliveryZoneRow = z.infer<typeof DeliveryZoneRowSchema>;

export const DeliveryDistanceBandSchema = z.enum([
  'UNDER_1',
  'FROM_1_TO_2',
  'FROM_2_TO_3',
  'OVER_3',
]);
export type DeliveryDistanceBand = z.infer<typeof DeliveryDistanceBandSchema>;

/** Straight-line miles from the shop: under 1, 1 to under 2, 2 to under 3, 3 or more. */
export const DeliveryDistanceRowSchema = z
  .object({ band: DeliveryDistanceBandSchema, ...GroupShape })
  .strict();
export type DeliveryDistanceRow = z.infer<typeof DeliveryDistanceRowSchema>;

export const DeliveryDistancesSchema = z
  .object({
    /** False when the hub does not know where the shop is: no distances at all. */
    shopKnown: z.boolean(),
    /** Deliveries with no stored position (or all of them when the shop is unknown). */
    noPosition: Count,
    /** Always all four bands, nearest first. */
    rows: z.array(DeliveryDistanceRowSchema),
  })
  .strict();
export type DeliveryDistances = z.infer<typeof DeliveryDistancesSchema>;

/** The hour each delivery was sent, in the shop's time zone, as the sales report finds it. */
export const DeliveryHourRowSchema = z
  .object({ hour: z.number().int().min(0).max(23), ...GroupShape })
  .strict();
export type DeliveryHourRow = z.infer<typeof DeliveryHourRowSchema>;

export const DeliveryReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    totals: DeliveryTotalsSchema,
    promise: DeliveryPromiseSchema,
    /** Most minutes late first (then the earliest promise), at most DELIVERY_LATE_LIST_LIMIT. */
    late: z.array(DeliveryLateRowSchema),
    /** Most deliveries first. */
    drivers: z.array(DeliveryDriverRowSchema),
    /** Most deliveries first; no zone recorded last. */
    zones: z.array(DeliveryZoneRowSchema),
    distances: DeliveryDistancesSchema,
    /** Hours with deliveries, 0 to 23. */
    hours: z.array(DeliveryHourRowSchema),
  })
  .strict();
export type DeliveryReport = z.infer<typeof DeliveryReportSchema>;
