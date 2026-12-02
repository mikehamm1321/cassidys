import { z } from 'zod';

export const MoneyAccountSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('DRAWER_CASH'), drawerId: z.uuid() }).strict(),
  z.object({ kind: z.literal('DRIVER_CASH'), shiftId: z.uuid() }).strict(),
  z.object({ kind: z.literal('DRIVER_TIPS_PAYABLE'), shiftId: z.uuid() }).strict(),
  ...(
    [
      'ORDER_CLEARING',
      'PROCESSOR_CLEARING',
      'CASH_VARIANCE',
      'OPENING_EQUITY',
      'TIPS_HELD',
      /** M6-T06: cash taken at the counter, in the register. */
      'REGISTER_CASH',
      /** M6-T06 (ADR-0014): cards charged on the shop's own card terminal, owed by its processor. */
      'EXTERNAL_CARD',
      /**
       * ADR-0019: customer credit used to pay orders, less what was put back. A shop-level
       * control account like EXTERNAL_CARD; no money came in, so it is never a takings account.
       */
      'CUSTOMER_CREDIT_REDEEMED',
    ] as const
  ).map((kind) => z.object({ kind: z.literal(kind) }).strict()),
]);
export type MoneyAccount = z.infer<typeof MoneyAccountSchema>;
export const LedgerSourceSchema = z.enum([
  'DRAWER_OPEN',
  'BANK_ISSUED',
  'CASH_CAPTURED',
  'CASH_HANDED_IN',
  'CARD_CAPTURED',
  'CARD_TIP_EARNED',
  'CARD_TIP_PAID',
  'CASH_VARIANCE',
  'REVERSAL',
  /** M6-T09: a Stripe-confirmed card refund (its own source, never a reversal). */
  'CARD_REFUNDED',
  /** M6-T06: staff recorded cash taken at the counter. */
  'COUNTER_CASH_RECORDED',
  /** M6-T06 (ADR-0014): staff recorded a card charged on the shop's own terminal. */
  'EXTERNAL_CARD_RECORDED',
  /** M6-T06b: a recorded payment taken back in full (wrong button, not paid, money returned). */
  'TENDER_REVERSED',
  'TENDER_CORRECTED',
  'TENDER_REFUNDED',
  /** ADR-0019: an order paid, in part or in full, with the credit on its customer's file. */
  'CUSTOMER_CREDIT_RECORDED',
]);
/** Internal hub contract, never accepted as arbitrary postings from a client. */
export const LedgerPostSchema = z
  .object({
    sourceType: LedgerSourceSchema,
    sourceId: z.uuid(),
    reason: z.string().trim().min(1).max(200),
    postings: z
      .array(
        z
          .object({
            account: MoneyAccountSchema,
            deltaCents: z
              .number()
              .int()
              .min(Number.MIN_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER)
              .refine((n) => n !== 0),
          })
          .strict(),
      )
      .min(2)
      .max(32),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.postings.some((p) => !Number.isSafeInteger(p.deltaCents))) return;
    if (value.postings.reduce((sum, p) => sum + BigInt(p.deltaCents), 0n) !== 0n)
      ctx.addIssue({
        code: 'custom',
        message: 'Journal postings must balance to zero',
        path: ['postings'],
      });
    const accounts = new Set(value.postings.map((p) => JSON.stringify(p.account)));
    if (accounts.size !== value.postings.length)
      ctx.addIssue({
        code: 'custom',
        message: 'Combine postings for the same account',
        path: ['postings'],
      });
  });
export type LedgerPost = z.infer<typeof LedgerPostSchema>;
