import { z } from 'zod';
import { RecordedTenderSchema } from './tender';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const amount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** Whole existing counter payment only; the hub derives its amount. No money moves. */
export const CorrectTenderRequestSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    tender: RecordedTenderSchema,
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type CorrectTenderRequest = z.infer<typeof CorrectTenderRequestSchema>;

export const OrderTenderCorrectedSchema = z
  .object({
    type: z.literal('OrderTenderCorrected'),
    paymentId: uuid,
    correctionId: uuid,
    from: RecordedTenderSchema,
    to: RecordedTenderSchema,
    amountCents: amount,
  })
  .strict()
  .refine((e) => e.from !== e.to, 'A correction must change the tender');

export const CorrectedTenderResultSchema = z
  .object({
    correctionId: uuid,
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    from: RecordedTenderSchema,
    to: RecordedTenderSchema,
    amountCents: amount,
  })
  .strict();
export type CorrectedTenderResult = z.infer<typeof CorrectedTenderResultSchema>;

export const TenderCorrectionListQuerySchema = z
  .object({ date: z.iso.date().optional(), after: uuid.optional() })
  .strict();
export const CorrectableReceiptSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    displayNumber: z.number().int().nonnegative().nullable(),
    amountCents: amount,
    originalTender: RecordedTenderSchema,
    tender: RecordedTenderSchema,
    recordedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type CorrectableReceipt = z.infer<typeof CorrectableReceiptSchema>;
export const TenderCorrectionPageSchema = z
  .object({
    businessDate: z.iso.date(),
    payments: z.array(CorrectableReceiptSchema).max(50),
    nextCursor: uuid.nullable(),
  })
  .strict();
export type TenderCorrectionPage = z.infer<typeof TenderCorrectionPageSchema>;
