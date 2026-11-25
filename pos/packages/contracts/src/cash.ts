import { z } from 'zod';
import { FulfillmentStatusSchema, PaymentStatusSchema } from './order';
const uuid = z.uuid().transform((value) => value.toLowerCase());
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = amount.min(1);
const signed = z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const version = z.number().int().nonnegative();
const reason = z.string().trim().min(1).max(200);
const shift = { shiftId: uuid, expectedVersion: version };
const transfer = { ...shift, drawerId: uuid, amountCents: positive, reason };
const tipAllocations = z
  .array(z.object({ tipEntryId: uuid, amountCents: positive }).strict())
  .min(1)
  .max(100)
  .refine(
    (allocations) => new Set(allocations.map((a) => a.tipEntryId)).size === allocations.length,
    'Choose each earned tip once',
  );
export const CashCommandSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('PAY_CARD_TIPS'),
      ...shift,
      drawerId: uuid,
      allocations: tipAllocations,
    })
    .strict(),
  z
    .object({
      type: z.literal('SETTLE'),
      ...shift,
      expectedBalanceCents: signed,
      receiptsReceived: z.literal(true),
      allCashReceived: z.literal(true),
      varianceReason: reason.optional(),
    })
    .strict()
    .refine(
      (c) => c.expectedBalanceCents === 0 || !!c.varianceReason,
      'Explain the cash difference before accepting it',
    ),
  z
    .object({
      type: z.literal('CAPTURE_CASH'),
      ...shift,
      orderId: uuid,
      expectedRevision: version.min(1),
      amountCents: positive,
      tenderedCents: positive,
    })
    .strict()
    .refine((c) => c.tenderedCents >= c.amountCents, 'Tender must cover the collected amount'),
  z
    .object({
      type: z.literal('CREATE_DRAWER'),
      drawerId: uuid,
      name: z.string().trim().min(1).max(80),
      openingCents: amount,
    })
    .strict(),
  /** Q-82: a bank may be $0 (a driver sent out with no cash); it is still a recorded bank. */
  z.object({ type: z.literal('ISSUE_BANK'), ...transfer, amountCents: amount }).strict(),
  z.object({ type: z.literal('HAND_IN'), ...transfer }).strict(),
  z.object({ type: z.literal('DECLARE_CASH_TIPS'), ...shift, amountCents: amount }).strict(),
  /**
   * Owner, 2026-11-25 (note 6, D-6): one manager press ends a driver's cash for the shift. The
   * hub collects what delivered orders still owe as this driver's cash, takes the cash handed
   * in into the shop's Register drawer, settles, and completes the delivered orders that are
   * paid. `expectedOwedCents` is the "Cash owed by driver" the screen showed; the hub refuses
   * if its own figure differs. A different amount handed in needs a reason.
   */
  z
    .object({
      type: z.literal('CASH_OUT'),
      ...shift,
      expectedOwedCents: amount,
      handedInCents: amount,
      reason: reason.optional(),
    })
    .strict()
    .refine(
      (c) => c.handedInCents === c.expectedOwedCents || !!c.reason,
      'Say why the cash handed in is different',
    ),
]);
export type CashCommand = z.infer<typeof CashCommandSchema>;
export const CashMovementSchema = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('CARD_TIP_PAID'), drawerId: uuid, allocations: tipAllocations })
    .strict(),
  z
    .object({
      type: z.literal('CARD_TIP_EARNED'),
      paymentId: uuid,
      orderId: uuid,
      amountCents: positive,
    })
    .strict(),
  z
    .object({
      type: z.literal('VARIANCE_ACCEPTED'),
      deltaCents: signed.refine((n) => n !== 0),
      reason,
    })
    .strict(),
  z
    .object({
      type: z.literal('CASH_CAPTURED'),
      paymentId: uuid,
      orderId: uuid,
      amountCents: positive,
    })
    .strict(),
  /**
   * Q-89 (owner, 2026-11-23): money given back to a customer out of the cash the driver still
   * holds, for one payment that driver collected. Written with the refund that it belongs
   * to; it lowers what the driver hands in.
   */
  z
    .object({
      type: z.literal('CASH_RETURNED'),
      paymentId: uuid,
      orderId: uuid,
      amountCents: positive,
    })
    .strict(),
  z.object({ type: z.literal('BANK_ISSUED'), drawerId: uuid, amountCents: amount }).strict(),
  z.object({ type: z.literal('CASH_HANDED_IN'), drawerId: uuid, amountCents: positive }).strict(),
  z.object({ type: z.literal('CASH_TIPS_DECLARED'), amountCents: positive }).strict(),
]);
export type CashMovement = z.infer<typeof CashMovementSchema>;
export const CashSavedSchema = z
  .object({
    commandId: uuid,
    drawerId: uuid.optional(),
    shiftId: uuid.optional(),
    version: version.optional(),
    paymentId: uuid.optional(),
    orderRevision: version.min(1).optional(),
    changeCents: amount.optional(),
    remainingCents: amount.optional(),
    settlementId: uuid.optional(),
  })
  .strict();
export type CashSaved = z.infer<typeof CashSavedSchema>;
export const CashSettlementSchema = z
  .object({
    id: uuid,
    shiftId: uuid,
    driverId: uuid,
    approvedBy: uuid,
    settledAt: z.iso.datetime({ offset: true }),
    bankIssuedCents: amount,
    cashCapturedCents: amount,
    /**
     * Q-89: given back to customers out of the driver's hand. Present only when there was
     * any (absent means none), so a settlement without one reads as it always did.
     */
    cashReturnedCents: positive.optional(),
    cashHandedInCents: amount,
    cardTipsEarnedCents: amount,
    cardTipsPaidCents: amount,
    declaredCashTipsCents: amount,
    varianceCents: signed,
    varianceReason: reason.nullable(),
    receiptsReceived: z.literal(true),
    allCashReceived: z.literal(true),
  })
  .strict();
export type CashSettlement = z.infer<typeof CashSettlementSchema>;
export const CashProjectionSchema = z.object({
  cashBalanceCents: signed,
  cardTipsOwedCents: amount,
  declaredCashTipsCents: amount,
  countedCashCents: amount.nullable(),
  varianceCents: signed.nullable(),
  drawerChanges: z.array(z.object({ drawerId: uuid, deltaCents: signed })),
  unpaidCardTips: z.array(z.object({ tipEntryId: uuid, remainingCents: positive })),
});
export const DriverCashSchema = z.object({
  shiftId: uuid,
  driverId: uuid,
  version,
  status: z.enum(['UNSTARTED', 'OPEN', 'SETTLED']),
  shiftStatus: z.enum(['OPEN', 'CLOSED']),
  projection: CashProjectionSchema,
  settlement: CashSettlementSchema.nullable().default(null),
});
export type DriverCash = z.infer<typeof DriverCashSchema>;
/** Hub-priced summaries only; no customer/contact or provider identities. */
export const DriverCashViewSchema = z.object({
  cash: DriverCashSchema,
  activeRun: z.boolean(),
  /**
   * M6-T06 (ADR-0014): this shift's deliveries paid by card on the shop's own terminal. The
   * driver does not owe this; it is shown beside the cash so the settlement adds up.
   */
  creditCents: amount.default(0),
  /**
   * Q-89: money given back to customers out of this driver's hand on this shift. Already
   * taken off the cash to hand in; shown so the page adds up. Absent from an older hub.
   */
  returnedCents: amount.default(0),
  /**
   * Owner, 2026-11-25 (note 6, D-6): the driver's cash-out, worked out by the hub. Delivered
   * orders only. `paidByCardCents` is everything on them the driver did not collect (card on
   * the shop terminal, online, customer credit, paid at the counter); `cashOwedCents` is the
   * cash the driver hands in, besides the bank. Total = paid by card + given back + handed in
   * before + owed. `bankCents` is the bank coming back. Absent from an older hub.
   */
  cashOut: z
    .object({
      deliveriesTotalCents: amount,
      paidByCardCents: amount,
      handedInCents: amount,
      cashOwedCents: amount,
      bankCents: amount,
    })
    .optional(),
  orders: z.array(
    z.object({
      orderId: uuid,
      displayNumber: z.number().int().positive().nullable(),
      revision: version.min(1),
      /** Part of this order paid by card on the shop's own terminal (M6-T06). */
      creditCents: amount.default(0),
      fulfillmentStatus: FulfillmentStatusSchema,
      paymentStatus: PaymentStatusSchema,
      totalCents: amount.nullable(),
      capturedCents: amount,
      dueCents: amount.nullable(),
      collectible: z.boolean(),
    }),
  ),
});
export type DriverCashView = z.infer<typeof DriverCashViewSchema>;
export const CashDrawersSchema = z.array(
  z.object({ id: uuid, name: z.string(), active: z.boolean(), balanceCents: signed }),
);
