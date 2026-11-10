import { z } from 'zod';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const cents = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/**
 * M6-T06 (ADR-0014): how staff say an order was paid. The POS charges nothing: cards are
 * charged on the shop's own card terminal, cash goes into the register. Both are records
 * made by a signed-in employee.
 * - CASH: cash taken at the counter (delivery cash is the driver's, collected on the shift).
 * - CREDIT: a card charged on the shop's card terminal, at the counter or keyed in for a
 *   phone order.
 */
export const RecordedTenderSchema = z.enum(['CASH', 'CREDIT']);
export type RecordedTender = z.infer<typeof RecordedTenderSchema>;

/**
 * One payment for the whole balance due (the shop does not split checks, Q-55). The
 * terminal names the order, the revision and the amount it showed; the hub records it only
 * when that amount is exactly what is still due. For cash, `tenderedCents` is what the
 * customer handed over (the hub answers the change); never sent for credit.
 */
export const RecordTenderRequestSchema = z
  .object({
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    tender: RecordedTenderSchema,
    amountCents: cents,
    tenderedCents: cents.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.tender === 'CASH') {
      if (value.tenderedCents === undefined)
        ctx.addIssue({ code: 'custom', message: 'Cash needs the amount handed over' });
      else if (value.tenderedCents < value.amountCents)
        ctx.addIssue({ code: 'custom', message: 'Cash handed over must cover the amount' });
    } else if (value.tenderedCents !== undefined)
      ctx.addIssue({ code: 'custom', message: 'Only cash has an amount handed over' });
  });
export type RecordTenderRequest = z.infer<typeof RecordTenderRequestSchema>;

export const RecordedTenderResultSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    tender: RecordedTenderSchema,
    amountCents: cents,
    /** Cash only: what to give back. Zero for credit. */
    changeCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type RecordedTenderResult = z.infer<typeof RecordedTenderResultSchema>;
