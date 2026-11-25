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
 * One payment on an order. The terminal names the order, the revision and the amount it
 * showed. Without `dueCents` it is a payment for the whole balance: the hub records it only
 * when the amount is exactly what is still due. For cash, `tenderedCents` is what the
 * customer handed over (the hub answers the change); never sent for credit.
 *
 * M6-T07 (Q-59), a split check: with `dueCents` (the balance the terminal showed as still
 * due) the amount may be a part of it. The hub records the part only when that balance is
 * exactly what it has itself; the order stays partly paid until the parts reach the total.
 */
export const RecordTenderRequestSchema = z
  .object({
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    tender: RecordedTenderSchema,
    amountCents: cents,
    dueCents: cents.optional(),
    tenderedCents: cents.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.dueCents !== undefined && value.amountCents > value.dueCents)
      ctx.addIssue({ code: 'custom', message: 'A part cannot be more than the balance due' });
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
    /**
     * What the order still owes after this payment (M6-T07); zero when it is paid. Records
     * saved before split checks were always the whole balance, hence the default.
     */
    remainingCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
  })
  .strict();
export type RecordedTenderResult = z.infer<typeof RecordedTenderResultSchema>;

/**
 * Note 12 (owner, 2026-11-25): "complete ticket - cash/credit, amount, done then the ticket
 * prints" (POST /v1/tenders/complete-ticket). A pickup or dine-in order the kitchen has: the
 * hub records the payment, when one is named (exactly as POST /v1/tenders does), and once the
 * order is paid walks it on to COMPLETED with the usual lifecycle events, in one transaction.
 * Without `payment` the order must already be paid in full.
 */
export const CompleteTicketRequestSchema = z
  .object({
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    payment: z
      .object({
        tender: RecordedTenderSchema,
        amountCents: cents,
        dueCents: cents.optional(),
        tenderedCents: cents.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const p = value.payment;
    if (p === undefined) return;
    if (p.dueCents !== undefined && p.amountCents > p.dueCents)
      ctx.addIssue({ code: 'custom', message: 'A part cannot be more than the balance due' });
    if (p.tender === 'CASH') {
      if (p.tenderedCents === undefined)
        ctx.addIssue({ code: 'custom', message: 'Cash needs the amount handed over' });
      else if (p.tenderedCents < p.amountCents)
        ctx.addIssue({ code: 'custom', message: 'Cash handed over must cover the amount' });
    } else if (p.tenderedCents !== undefined)
      ctx.addIssue({ code: 'custom', message: 'Only cash has an amount handed over' });
  });
export type CompleteTicketRequest = z.infer<typeof CompleteTicketRequestSchema>;

export const CompletedTicketResultSchema = z
  .object({
    orderId: uuid,
    /** The order's revision after this command. */
    orderRevision: z.number().int().positive(),
    /** True once the order is COMPLETED; false when a part payment left a balance. */
    completed: z.boolean(),
    /** What the order still owes (zero once completed). */
    remainingCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** The payment this command recorded, when it named one. */
    payment: RecordedTenderResultSchema.optional(),
  })
  .strict();
export type CompletedTicketResult = z.infer<typeof CompletedTicketResultSchema>;

/**
 * ADR-0019 (owner, 2026-11-24): pay an order with the credit on its customer's file
 * (POST /v1/tenders/customer-credit). Its own request, not a third value of the Cash-or-Credit
 * choice above: that choice is also what a refund and a correction name, and credit is never
 * either of those.
 *
 * `dueCents` is always sent (the balance the terminal showed); the amount is a part of it or
 * all of it. No kind, no cash handed over, no tip, and the customer is the order's own: the
 * terminal names none. A manager's PIN approves every one (`overrideId`); without it the hub
 * answers 403 PERMISSION_DENIED with the challenge to approve, whoever is signed in.
 */
export const RecordCustomerCreditRequestSchema = z
  .object({
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    amountCents: cents,
    dueCents: cents,
    /** A manager's approval of exactly this payment (POST /v1/auth/override, CUSTOMER_CREDIT). */
    overrideId: uuid.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.amountCents > value.dueCents)
      ctx.addIssue({ code: 'custom', message: 'Credit cannot pay more than the balance due' });
  });
export type RecordCustomerCreditRequest = z.infer<typeof RecordCustomerCreditRequestSchema>;

export const RecordedCustomerCreditResultSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    amountCents: cents,
    /** What the order still owes after this payment; zero when it is paid. */
    remainingCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** What is left on the customer's file after this payment. */
    balanceCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type RecordedCustomerCreditResult = z.infer<typeof RecordedCustomerCreditResultSchema>;

/**
 * How one payment on an order is listed (the payment sheet, the receipt). Wider than the
 * Cash-or-Credit choice: DRIVER_CASH was collected on a driver's shift, CARD_READER by the
 * hub's own reader, CUSTOMER_CREDIT (ADR-0019) came off the customer's file.
 */
export const OrderPaymentKindSchema = z.enum([
  'CASH',
  'CREDIT',
  'DRIVER_CASH',
  'CARD_READER',
  'CUSTOMER_CREDIT',
]);
export type OrderPaymentKind = z.infer<typeof OrderPaymentKindSchema>;

/**
 * M6-T06b: why a recorded payment is undone. Undoing never moves money by itself: it takes
 * the record back, so the books say what happened at the counter.
 * - WRONG_BUTTON: recorded as the wrong kind (Cash for a card, or the reverse); record it
 *   again the right way afterwards.
 * - NOT_PAID: recorded by mistake; the customer has not paid.
 * - MONEY_RETURNED: the money was given back (cash from the register, or a refund keyed on
 *   the shop's card terminal), usually after the order was cancelled.
 */
export const TenderUndoReasonSchema = z.enum(['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED']);
export type TenderUndoReason = z.infer<typeof TenderUndoReasonSchema>;

/**
 * Undo one recorded payment in full (PAYMENT_RECORD plus REFUND, or a manager's approval of
 * exactly this undo). The order owes the amount again; a cancelled order simply stops
 * holding the customer's money. Not for a completed order.
 */
export const UndoTenderRequestSchema = z
  .object({
    paymentId: uuid,
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    reason: TenderUndoReasonSchema,
    note: z.string().trim().min(1).max(200).optional(),
    /** A manager approval for exactly this undo, from the PIN sheet. */
    overrideId: uuid.optional(),
  })
  .strict();
export type UndoTenderRequest = z.infer<typeof UndoTenderRequestSchema>;

export const UndoneTenderResultSchema = z
  .object({
    reversalId: uuid,
    paymentId: uuid,
    orderId: uuid,
    orderRevision: z.number().int().positive(),
    /**
     * The kind of payment taken back. ADR-0019: an undone payment by customer credit says so
     * (the credit is back on the file); it is never answered as a card.
     */
    tender: z.enum([...RecordedTenderSchema.options, 'CUSTOMER_CREDIT']),
    amountCents: cents,
  })
  .strict();
export type UndoneTenderResult = z.infer<typeof UndoneTenderResultSchema>;

/** The payments recorded on one order, oldest first, for the payment sheet. */
export const OrderTendersSchema = z
  .object({
    payments: z.array(
      z
        .object({
          paymentId: uuid,
          /**
           * DRIVER_CASH: collected on a driver's shift. CARD_READER: the hub's own reader.
           * CUSTOMER_CREDIT (ADR-0019): paid from the credit on the customer's file.
           */
          tender: OrderPaymentKindSchema,
          originalTender: OrderPaymentKindSchema.optional(),
          corrections: z
            .array(
              z
                .object({
                  correctionId: uuid,
                  from: RecordedTenderSchema,
                  to: RecordedTenderSchema,
                  amountCents: cents,
                  reason: z.string(),
                  correctedAt: z.iso.datetime({ offset: true }),
                  correctedBy: z.string().nullable(),
                })
                .strict(),
            )
            .default([]),
          amountCents: cents,
          /**
           * Cash at the counter only: what the customer handed over and the change the hub
           * answered, as recorded (for the customer receipt). Absent for credit, driver cash
           * and a payment corrected to credit.
           */
          tenderedCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
          changeCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
          recordedAt: z.iso.datetime({ offset: true }),
          recordedBy: z.string().nullable(),
          /** Taken back by an undo. */
          undone: z.boolean(),
          /** A payment recorded at the counter that can still be undone. */
          canUndo: z.boolean(),
          /**
           * Owner, 2026-11-22: the undo reasons the hub accepts for this payment now, from
           * the checks the undo itself makes (driver cash: only MONEY_RETURNED). Empty when
           * it cannot be undone. Absent from an older hub: every reason, as before.
           */
          undoReasons: z.array(TenderUndoReasonSchema).optional(),
          /**
           * Q-81: cash a driver collected whose driver is not cashed out yet, so nothing can
           * be given back from the drawer until they are. Absent from an older hub.
           */
          driverNotCashedOut: z.boolean().optional(),
          /**
           * Q-89: a refund of this payment now comes off what its driver hands in (the driver
           * still holds the cash): the drawer does not open. Absent from an older hub.
           */
          refundFromDriver: z.boolean().optional(),
          /**
           * M6-T06c: money given back after the order was completed, recorded only (the
           * money moves from the register or on the card terminal). Oldest first.
           */
          refunds: z
            .array(
              z
                .object({
                  refundId: uuid,
                  amountCents: cents,
                  reason: z.string(),
                  refundedAt: z.iso.datetime({ offset: true }),
                  refundedBy: z.string().nullable(),
                })
                .strict(),
            )
            .default([]),
          refundedCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
          /** A completed order's recorded payment with something left to refund. */
          canRefund: z.boolean().default(false),
        })
        .strict()
        .transform((p) => ({ ...p, originalTender: p.originalTender ?? p.tender })),
    ),
    /**
     * M6-T07: what the order still owes, by the hub's count (its total less every payment,
     * less anything a card payment in progress holds). Zero when nothing can be recorded.
     */
    dueCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /**
     * M6-T07b: the order revision `dueCents` was read at, in the same statement. A terminal
     * whose payment was refused because the order moved on reads both here and names both
     * in its next record, so it never pairs a new balance with an old revision.
     */
    orderRevision: z.number().int().positive(),
    /**
     * Q-83, Q-88: whether the counter may take cash for this order now, by the same check
     * the payment makes (a delivery whose driver has left with it: no, the driver collects;
     * one only planned for a driver: yes). Absent from an older hub: a delivery is offered
     * Credit only, as before.
     */
    counterCashAllowed: z.boolean().optional(),
  })
  .strict();
export type OrderTenders = z.infer<typeof OrderTendersSchema>;
