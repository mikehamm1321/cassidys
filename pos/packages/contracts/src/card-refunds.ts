import { z } from 'zod';
import { PaymentReservationSchema } from './payment-attempts';

/**
 * Card refunds (M6-T09, PAYMENTS_SPEC "Refund and void behavior"). A terminal names the
 * captured payment, the amount and why; the hub checks authority, reserves the amount
 * under the payment's lock, asks Stripe once per refund (a saved idempotency key), and
 * records the money only when Stripe confirms it. TEST sandbox only until H-PAY.
 */
const uuid = z.uuid().transform((value) => value.toLowerCase());
const identity = z.string().trim().min(1).max(128);
const cents = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Why money goes back. OTHER needs a note. */
export const RefundReasonSchema = z.enum([
  'CUSTOMER_COMPLAINT',
  'WRONG_ORDER',
  'ORDER_CANCELLED',
  'CHARGED_TWICE',
  'OTHER',
]);
export type RefundReason = z.infer<typeof RefundReasonSchema>;

/** What a terminal sends: everything else comes from the saved payment. */
export const CardRefundRequestSchema = z
  .object({
    /** Chosen by the terminal, so a lost reply can still be followed. */
    refundId: uuid,
    paymentId: uuid,
    /** Order amount to give back (card tips are not refundable yet: Q-10/Q-39). */
    amountCents: cents,
    reason: RefundReasonSchema,
    note: z.string().trim().min(1).max(200).optional(),
    /** A manager approval for exactly this refund, when the cashier lacks REFUND. */
    overrideId: z.uuid().optional(),
  })
  .strict()
  .refine((v) => v.reason !== 'OTHER' || v.note !== undefined, {
    message: 'Say why in a note',
    path: ['note'],
  });
export type CardRefundRequest = z.infer<typeof CardRefundRequestSchema>;

/**
 * REQUESTED: saved, Stripe not answered yet (the amount is held). PENDING: Stripe has the
 * refund but has not finished it (still held). SUCCEEDED: money returned and recorded.
 * FAILED / CANCELLED: nothing returned; the amount is free again.
 */
export const CardRefundStateSchema = z.enum([
  'REQUESTED',
  'PENDING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
]);
export type CardRefundState = z.infer<typeof CardRefundStateSchema>;

/** Why a refund returned nothing. */
export const CardRefundFailureSchema = z.enum([
  /** Stripe took the refund and then reported it failed. */
  'PROVIDER_FAILED',
  /** Stripe refused it outright (more than is left, already refunded, disputed). */
  'REFUSED',
  /** The retry window closed and Stripe has no refund with this id: it was never made. */
  'NOT_CREATED',
]);
export type CardRefundFailure = z.infer<typeof CardRefundFailureSchema>;

export const CardRefundStatusSchema = z
  .object({
    refundId: z.uuid(),
    orderId: z.uuid(),
    /** The order's number on tickets, for the manager's list. */
    displayNumber: z.number().int().positive().nullable(),
    paymentId: z.uuid(),
    amountCents: cents,
    reason: RefundReasonSchema,
    note: z.string().nullable(),
    state: CardRefundStateSchema,
    failure: CardRefundFailureSchema.nullable(),
    /** The hub can no longer settle it by itself: a manager checks the Stripe Dashboard. */
    needsReview: z.boolean(),
    /**
     * Stripe confirmed the money went back. True with a state other than SUCCEEDED means the
     * hub has the receipt but could not record it yet: never refund it again.
     */
    moneyReturned: z.boolean(),
    requestedBy: z.object({ employeeId: z.uuid(), name: z.string() }).strict(),
    approvedBy: z.object({ employeeId: z.uuid(), name: z.string() }).strict(),
    requestedAt: z.iso.datetime({ offset: true }),
    resolvedAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();
export type CardRefundStatus = z.infer<typeof CardRefundStatusSchema>;

/** One captured card payment on an order and how much of it can still go back. */
export const RefundablePaymentSchema = z
  .object({
    paymentId: z.uuid(),
    amountCents: cents,
    tipCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    capturedAt: z.iso.datetime({ offset: true }),
    refundedCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** Asked for and not settled yet: held until Stripe answers. */
    heldCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    refundableCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** This hub can refund it (taken through its own card checkout, on this account). */
    refundable: z.boolean(),
  })
  .strict();
export type RefundablePayment = z.infer<typeof RefundablePaymentSchema>;

export const OrderCardRefundsSchema = z
  .object({
    orderId: z.uuid(),
    payments: RefundablePaymentSchema.array(),
    refunds: CardRefundStatusSchema.array(),
  })
  .strict();
export type OrderCardRefunds = z.infer<typeof OrderCardRefundsSchema>;

/**
 * The saved provider command (internal, never from a browser). `intent` is the original
 * checkout, so the adapter can prove the PaymentIntent is this hub's capture before refunding.
 */
export const RefundCommandSchema = z
  .object({
    refundId: uuid,
    /** Stripe idempotency key, fixed for the life of the refund. */
    key: identity,
    adapterVersion: identity,
    locationId: uuid,
    orderId: uuid,
    paymentId: uuid,
    paymentRef: identity,
    amountCents: cents,
    reason: RefundReasonSchema,
    intent: PaymentReservationSchema,
  })
  .strict()
  .refine(
    (v) => v.orderId === v.intent.orderId && v.amountCents <= v.intent.baseCents,
    'Invalid refund binding',
  );
export type RefundCommand = z.infer<typeof RefundCommandSchema>;

/** Sanitized provider receipt for one refund: never money by itself. */
export const RefundResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('REFUND'),
      reference: identity,
      paymentRef: identity,
      amountCents: cents,
      state: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('REFUSED'),
      paymentRef: identity,
      code: z.enum(['AMOUNT_TOO_LARGE', 'ALREADY_REFUNDED', 'DISPUTED', 'OTHER']),
    })
    .strict(),
  /** A search of the payment's refunds found none carrying this refund's id. */
  z.object({ kind: z.literal('ABSENT'), paymentRef: identity }).strict(),
]);
export type RefundResult = z.infer<typeof RefundResultSchema>;
