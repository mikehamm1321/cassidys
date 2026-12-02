import { z } from 'zod';
import { CartSchema } from './cart';
import { FulfillmentStatusSchema } from './order';
import { FulfillmentTypeSchema } from './menu';
import { QuoteOkSchema, QuoteResultSchema } from './quote';

export const CustomerOrderCursorSchema = z
  .object({ createdAt: z.iso.datetime(), id: z.uuid() })
  .strict();
export type CustomerOrderCursor = z.infer<typeof CustomerOrderCursorSchema>;
export const CustomerOrderHistorySchema = z
  .object({
    orders: z.array(
      z
        .object({
          id: z.uuid(),
          revision: z.number().int().positive(),
          /** Null for an order taken ahead until its day (Q-79): name it by `scheduledAt`. */
          displayNumber: z.number().int().positive().nullable(),
          businessDate: z.iso.date().nullable(),
          createdAt: z.iso.datetime(),
          submittedAt: z.iso.datetime(),
          /** When it is for; absent from an older hub. */
          scheduledAt: z.iso.datetime().nullable().optional(),
          fulfillmentType: FulfillmentTypeSchema,
          fulfillmentStatus: FulfillmentStatusSchema,
          totalCents: z.number().int(),
          lines: z.array(
            z
              .object({
                name: z.string(),
                variant: z.string(),
                quantity: z.number().int().positive(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    nextCursor: CustomerOrderCursorSchema.nullable(),
  })
  .strict();
export type CustomerOrderHistory = z.infer<typeof CustomerOrderHistorySchema>;

export const RepeatPreviewRequestSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    sourceOrderId: z.uuid(),
  })
  .strict();
export type RepeatPreviewRequest = z.infer<typeof RepeatPreviewRequestSchema>;
export const RepeatPreviewSchema = z
  .object({
    sourceOrderId: z.uuid(),
    sourceRevision: z.number().int().positive(),
    targetOrderId: z.uuid(),
    targetRevision: z.number().int().positive(),
    menuVersionId: z.uuid(),
    cart: CartSchema,
    previousQuote: QuoteOkSchema,
    quote: QuoteResultSchema,
    totalChangeCents: z.number().int().nullable(),
    lineChanges: z.array(
      z
        .object({
          lineId: z.string(),
          previousCents: z.number().int(),
          currentCents: z.number().int().nullable(),
          changeCents: z.number().int().nullable(),
        })
        .strict(),
    ),
    notices: z.array(z.string()),
    /** Binds confirmation to the source, target, current menu and reviewed quote. */
    previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type RepeatPreview = z.infer<typeof RepeatPreviewSchema>;
