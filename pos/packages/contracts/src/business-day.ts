import { z } from 'zod';
import { DailyClosePreviewSchema } from './daily-close';
import { TillViewSchema } from './till';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const CloseBusinessDayRequestSchema = z
  .object({
    businessDate: z.iso.date(),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type CloseBusinessDayRequest = z.infer<typeof CloseBusinessDayRequestSchema>;
/** Q-84: who marked a cancelled order's money as kept by the shop, and why. */
const KeptBySchema = z
  .object({
    employeeId: uuid,
    employeeName: z.string().min(1),
    keptAt: z.iso.datetime(),
    reason: z.string().min(1),
  })
  .strict();
/** POST /v1/business-days/held-payments/:orderId/acknowledge */
export const KeepHeldMoneyRequestSchema = z
  .object({
    /** The amount the manager saw: a different amount on the hub is refused, not kept. */
    heldCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type KeepHeldMoneyRequest = z.infer<typeof KeepHeldMoneyRequestSchema>;
/** One cancelled order's money kept by the shop: the answer to the route, and in a saved close. */
export const HeldMoneyKeptSchema = KeptBySchema.extend({
  orderId: uuid,
  displayNumber: z.number().int().nonnegative().nullable(),
  /** Absent: taken ahead and cancelled before its day, so it never had one (Q-79). */
  businessDate: z.iso.date().optional(),
  heldCents: z.number().int().positive(),
});
export type HeldMoneyKept = z.infer<typeof HeldMoneyKeptSchema>;
export const DailyCloseReadinessSchema = z
  .object({
    ready: z.boolean(),
    openOrders: count,
    pendingPayments: count,
    pendingRefunds: count,
    unsettledDrivers: count,
    /**
     * A4-01: cancelled orders still holding recorded money (never undone or refunded), so the
     * drawer would be short against the report. Present only when there are some. Q-84 (owner,
     * 2026-11-22): one that `blocks` stops the close until the money is recorded as returned
     * or a manager marks it `kept`. `blocks` absent: an older hub that only listed them.
     */
    cancelledWithPayments: z
      .array(
        z
          .object({
            orderId: uuid,
            displayNumber: z.number().int().nonnegative().nullable(),
            heldCents: z.number().int(),
            /** The order's business date; absent when taken ahead and cancelled before its day. */
            businessDate: z.iso.date().optional(),
            blocks: z.boolean().optional(),
            /** Its own day was already closed with it cancelled: listed, never blocks. */
            dayClosed: z.boolean().optional(),
            /** A manager marked this exact amount as kept by the shop. */
            kept: KeptBySchema.optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.ready ===
      ([v.openOrders, v.pendingPayments, v.pendingRefunds, v.unsettledDrivers].every(
        (n) => n === 0,
      ) && !(v.cancelledWithPayments ?? []).some((held) => held.blocks === true)),
    'Ready means no unresolved blocking work',
  );
export type DailyCloseReadiness = z.infer<typeof DailyCloseReadinessSchema>;
export const BusinessDayCloseMetadataSchema = z
  .object({
    id: uuid,
    locationId: uuid,
    businessDate: z.iso.date(),
    closedAt: z.iso.datetime(),
    employeeId: uuid,
    employeeName: z.string().min(1),
    /**
     * Q-84: cancelled orders' money the shop kept, as marked when the day closed, so the
     * bookkeeper sees why payments exceed sales. Absent when none (and on older closes).
     */
    keptMoney: z.array(HeldMoneyKeptSchema).optional(),
  })
  .strict();
export const BusinessDayCloseSchema = BusinessDayCloseMetadataSchema.extend({
  report: DailyClosePreviewSchema,
});
export type BusinessDayClose = z.infer<typeof BusinessDayCloseSchema>;
const money = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
/** Order money (payments less undos and refunds; no tips, no test cards) of other days' orders. */
const otherDay = z.object({ orders: count, cents: money, cashCents: money }).strict();
/**
 * Q-79: an order for a later business day is that day's sale, so its money can come in on
 * another day. `takenAhead` ("Taken ahead for later days"): recorded this day, in its tenders
 * and drawer, for orders that are not its sale (made on a later day, not made yet, or
 * cancelled before their day). `paidEarlier` ("Paid earlier"): recorded on earlier days for
 * orders that are this day's sale. Recorded payments - taken ahead + paid earlier is what
 * was paid on this day's own orders.
 */
export const DailyCloseOtherDaysSchema = z
  .object({ takenAhead: otherDay, paidEarlier: otherDay })
  .strict();
export type DailyCloseOtherDays = z.infer<typeof DailyCloseOtherDaysSchema>;
export const BusinessDayReviewSchema = z
  .object({
    report: DailyClosePreviewSchema,
    readiness: DailyCloseReadinessSchema,
    /** Q-79; optional so a client built before it still reads the review. */
    otherDays: DailyCloseOtherDaysSchema.optional(),
    /** RPT-S4: the day's till. The hub always sends it; optional for older clients. */
    till: TillViewSchema.optional(),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
    close: BusinessDayCloseMetadataSchema.nullable(),
  })
  .strict();
export type BusinessDayReview = z.infer<typeof BusinessDayReviewSchema>;
