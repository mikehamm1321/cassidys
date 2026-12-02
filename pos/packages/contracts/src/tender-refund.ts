import { z } from 'zod';
import { RecordedTenderSchema } from './tender';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** Records money already returned externally. Never calls a processor. */
export const RefundTenderRequestSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    amountCents: amount,
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type RefundTenderRequest = z.infer<typeof RefundTenderRequestSchema>;
export const RefundedTenderResultSchema = z
  .object({
    refundId: uuid,
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    tender: RecordedTenderSchema,
    amountCents: amount,
    remainingCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type RefundedTenderResult = z.infer<typeof RefundedTenderResultSchema>;
export const OrderTenderRefundedSchema = z
  .object({
    type: z.literal('OrderTenderRefunded'),
    refundId: uuid,
    paymentId: uuid,
    amountCents: amount,
    refundedCents: amount,
    capturedCents: amount,
  })
  .strict()
  .refine(
    (e) => e.amountCents <= e.refundedCents && e.refundedCents <= e.capturedCents,
    'Refunds must fit what was captured',
  );
