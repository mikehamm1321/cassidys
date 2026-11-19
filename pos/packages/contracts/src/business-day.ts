import { z } from 'zod';
import { DailyClosePreviewSchema } from './daily-close';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const CloseBusinessDayRequestSchema = z
  .object({
    businessDate: z.iso.date(),
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type CloseBusinessDayRequest = z.infer<typeof CloseBusinessDayRequestSchema>;
export const DailyCloseReadinessSchema = z
  .object({
    ready: z.boolean(),
    openOrders: count,
    pendingPayments: count,
    pendingRefunds: count,
    unsettledDrivers: count,
    /**
     * A4-01: cancelled orders still holding recorded money (never undone or refunded), so the
     * drawer would be short against the report. Present only when there are some. Shown to
     * the manager before closing; it does not stop the close, because some recorded money
     * cannot be undone in the POS yet (a driver's cash) and a shop may keep a payment on
     * purpose (Q-84).
     */
    cancelledWithPayments: z
      .array(
        z
          .object({
            orderId: uuid,
            displayNumber: z.number().int().nonnegative().nullable(),
            heldCents: z.number().int(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.ready ===
      [v.openOrders, v.pendingPayments, v.pendingRefunds, v.unsettledDrivers].every((n) => n === 0),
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
  })
  .strict();
export const BusinessDayCloseSchema = BusinessDayCloseMetadataSchema.extend({
  report: DailyClosePreviewSchema,
});
export type BusinessDayClose = z.infer<typeof BusinessDayCloseSchema>;
export const BusinessDayReviewSchema = z
  .object({
    report: DailyClosePreviewSchema,
    readiness: DailyCloseReadinessSchema,
    reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
    close: BusinessDayCloseMetadataSchema.nullable(),
  })
  .strict();
export type BusinessDayReview = z.infer<typeof BusinessDayReviewSchema>;
