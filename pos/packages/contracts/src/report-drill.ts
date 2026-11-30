import { z } from 'zod';
import { ChannelSchema, FulfillmentTypeSchema } from './menu';

const BusinessDateSchema = z.iso.date();
const Cents = z.number().int();
const Count = z.number().int().min(0);
const Hour = z.coerce.number().int().min(0).max(23);

/** The most rows one drill-down lists (newest first); `total` still counts them all. */
export const REPORT_DRILL_LIMIT = 200;

/** A staff order whose employee was not recorded (the operations report's "Not recorded" row). */
export const DRILL_EMPLOYEE_UNRECORDED = 'UNRECORDED';
/** A delivery with no zone recorded (the delivery report's "No zone recorded" row). */
export const DRILL_ZONE_NONE = 'NONE';

/**
 * RPT-R56 (audit G7): the filters of a drill-down, each narrowing the counted orders of the
 * dates. Every one matches the report it is opened from, so the list adds up to the figure:
 * - `channel`, `type`: the order's channel and order type (summary rows).
 * - `employee`: who took the order, as the operations report finds it (the first send's
 *   employee, else who started it; website, phone assistant and marketplace orders have
 *   none). `UNRECORDED` is a counter or phone order with nobody recorded.
 * - `hour`: 0 to 23, the hour it was first sent, in the shop's time zone (the hourly section).
 * - `kitchenHour`: 0 to 23, the hour it was fired, only orders with a kitchen time (Ready at
 *   or after firing), as "Kitchen time by hour" counts them.
 * - `date`: one business date inside the range.
 * - `item`: a menu item id on any of the order's lines.
 * - `zone`: a delivery whose zone recorded with the order is this one (`NONE`: none).
 * - `driver`: a delivery whose delivered stop was on this driver's trip.
 * - `lateMinutes`: a delivery delivered more than N minutes after it was fired (door to
 *   door, as the service report's late deliveries are over 45).
 * - `order`: one order (an order number on a list).
 */
export const ReportDrillFiltersSchema = z
  .object({
    channel: ChannelSchema.optional(),
    type: FulfillmentTypeSchema.optional(),
    employee: z.union([z.uuid(), z.literal(DRILL_EMPLOYEE_UNRECORDED)]).optional(),
    hour: Hour.optional(),
    kitchenHour: Hour.optional(),
    date: BusinessDateSchema.optional(),
    item: z.string().min(1).max(120).optional(),
    zone: z.string().min(1).max(120).optional(),
    driver: z.uuid().optional(),
    lateMinutes: z.coerce.number().int().min(0).max(1440).optional(),
    order: z.uuid().optional(),
  })
  .strict();
export type ReportDrillFilters = z.infer<typeof ReportDrillFiltersSchema>;

/** GET /v1/reports/orders?from&to&… (REPORTS_VIEW, at most 366 days). */
export const ReportDrillQuerySchema = ReportDrillFiltersSchema.extend({
  from: BusinessDateSchema,
  to: BusinessDateSchema,
}).strict();
export type ReportDrillQuery = z.infer<typeof ReportDrillQuerySchema>;

/** Who took the order: a person, a self-service channel's row, or nobody recorded. */
export const ReportDrillTakerSchema = z
  .object({
    kind: z.enum(['EMPLOYEE', 'CHANNEL', 'UNRECORDED']),
    /** A staff member's display name, or the channel row's name ("Website"). */
    name: z.string(),
  })
  .strict();
export type ReportDrillTaker = z.infer<typeof ReportDrillTakerSchema>;

/**
 * One order behind a figure. Never a customer name, phone, address or note: the order
 * number, when and how it came in, who took it and its money.
 */
export const ReportDrillRowSchema = z
  .object({
    orderId: z.uuid(),
    /** The number on its day; null when it had none. */
    displayNumber: z.number().int().min(1).nullable(),
    businessDate: BusinessDateSchema,
    /** When it was first sent to the kitchen; null when the hub has no send recorded. */
    sentAt: z.iso.datetime({ offset: true }).nullable(),
    channel: ChannelSchema,
    fulfillmentType: FulfillmentTypeSchema,
    takenBy: ReportDrillTakerSchema,
    /** Gross minus discounts, before tax and fees, as every report's net. */
    netCents: Cents,
    /** Refunds given on these dates on this order (Q-128: dated the day each was given). */
    refundCents: Cents,
    /** The order's fulfillment status (never a draft or cancelled here). */
    status: z.string(),
    paymentStatus: z.string(),
  })
  .strict();
export type ReportDrillRow = z.infer<typeof ReportDrillRowSchema>;

export const ReportDrillSchema = z
  .object({
    from: BusinessDateSchema,
    to: BusinessDateSchema,
    timeZone: z.string(),
    generatedAt: z.iso.datetime({ offset: true }),
    filters: ReportDrillFiltersSchema,
    /** Every matching order, also those past the list. */
    total: Count,
    totals: z
      .object({
        netCents: Cents,
        /** Refunds given on these dates on the matching orders. */
        refundCents: Cents,
        netAfterRefundsCents: Cents,
      })
      .strict(),
    /** True when there are more than `REPORT_DRILL_LIMIT` (the newest are listed). */
    truncated: z.boolean(),
    /** Newest sent first, at most `REPORT_DRILL_LIMIT`. */
    rows: z.array(ReportDrillRowSchema).max(REPORT_DRILL_LIMIT),
  })
  .strict();
export type ReportDrill = z.infer<typeof ReportDrillSchema>;
