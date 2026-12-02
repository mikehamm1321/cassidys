import { z } from 'zod';
import { FulfillmentTypeSchema } from './menu';
import { ReportComparisonSchema } from './report-summary';

/**
 * Wave 10: the service report, GET /v1/reports/service?from&to (REPORTS_VIEW), at most 366
 * days. How fast the kitchen and the drivers are. Counted as the sales report counts: orders
 * with a business date in the range that are not drafts and not cancelled.
 *
 * Every time is whole seconds, from timestamps the hub really keeps:
 * - sent: when the order was fired to the kitchen (its first OrderFired event). An order
 *   taken for later is timed from when it was fired, not from when it was taken.
 * - ready: when staff marked it ready (its first OrderReady event, pressed after the kitchen
 *   finishes; every order passes it before pickup, serving or delivery).
 * - out: when its driver left (the delivery run that delivered it).
 * - delivered: when the driver marked it delivered.
 * - picked up: when staff marked a pickup order picked up (OrderPickedUp).
 * An order missing a step is left out of that step's figures and counted in `notMeasured`,
 * never as zero. Medians and 90th percentiles are PostgreSQL percentile_cont, rounded; null
 * when nothing was measured.
 */

const BusinessDateSchema = z.iso.date();
const Seconds = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();

/** Door to door longer than this is a late delivery (45 minutes; the owner can ask for another). */
export const LATE_DELIVERY_SECONDS = 45 * 60;

/** Orders measured, their median and 90th-percentile seconds. */
const TimingShape = {
  orders: Count,
  medianSeconds: Seconds.nullable(),
  p90Seconds: Seconds.nullable(),
};

export const ServiceKitchenTypeRowSchema = z
  .object({ type: FulfillmentTypeSchema, ...TimingShape, notMeasured: Count })
  .strict();
export type ServiceKitchenTypeRow = z.infer<typeof ServiceKitchenTypeRowSchema>;

/** One hour of the day the orders were sent (shop time zone); only hours with measured orders. */
export const ServiceKitchenHourRowSchema = z
  .object({ hour: z.number().int().min(0).max(23), ...TimingShape })
  .strict();
export type ServiceKitchenHourRow = z.infer<typeof ServiceKitchenHourRowSchema>;

/** Sent to ready. */
export const ServiceKitchenSchema = z
  .object({
    ...TimingShape,
    notMeasured: Count,
    byType: z.array(ServiceKitchenTypeRowSchema),
    byHour: z.array(ServiceKitchenHourRowSchema),
  })
  .strict();
export type ServiceKitchen = z.infer<typeof ServiceKitchenSchema>;

export const ServiceDeliverySchema = z
  .object({
    /** Delivery orders marked delivered. */
    deliveries: Count,
    /** Delivery orders in the range not (yet) delivered: still out, failed, never sent out. */
    notMeasured: Count,
    /** Ready to out: waiting for a driver (from the last time it was ready before that trip). */
    waitMedianSeconds: Seconds.nullable(),
    waitP90Seconds: Seconds.nullable(),
    /** Out to delivered: on the road. */
    roadMedianSeconds: Seconds.nullable(),
    roadP90Seconds: Seconds.nullable(),
    /** Sent to delivered: door to door. */
    doorMedianSeconds: Seconds.nullable(),
    doorP90Seconds: Seconds.nullable(),
    lateThresholdSeconds: Seconds,
    /** Deliveries whose door to door was longer than the threshold. */
    late: Count,
    /** late / deliveries in basis points. */
    lateBps: z.number().int().min(0).max(10_000),
  })
  .strict();
export type ServiceDelivery = z.infer<typeof ServiceDeliverySchema>;

/** One driver's deliveries in the range (no tips: see the report notes). */
export const ServiceDriverRowSchema = z
  .object({
    employeeId: z.string().min(1),
    name: z.string(),
    deliveries: Count,
    roadMedianSeconds: Seconds.nullable(),
    doorMedianSeconds: Seconds.nullable(),
  })
  .strict();
export type ServiceDriverRow = z.infer<typeof ServiceDriverRowSchema>;

/** Pickup orders: sent to picked up (handed over). */
export const ServicePickupSchema = z.object({ ...TimingShape, notMeasured: Count }).strict();
export type ServicePickup = z.infer<typeof ServicePickupSchema>;

export const ServiceReportSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string().min(1),
    generatedAt: z.iso.datetime({ offset: true }),
    kitchen: ServiceKitchenSchema,
    /** Null when the range has no delivery orders. */
    delivery: ServiceDeliverySchema.nullable(),
    /** Busiest first; empty when nothing was delivered. */
    drivers: z.array(ServiceDriverRowSchema),
    /** Null when the range has no pickup orders. */
    pickup: ServicePickupSchema.nullable(),
    /** Wave 16 (w53): the headline figures against the days before. */
    comparison: ReportComparisonSchema.optional(),
  })
  .strict();
export type ServiceReport = z.infer<typeof ServiceReportSchema>;
