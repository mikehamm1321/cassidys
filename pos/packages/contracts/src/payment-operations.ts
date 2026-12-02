import { z } from 'zod';
import { PaymentReservationSchema } from './payment-attempts';
const identity = z.string().trim().min(1).max(128);
const uuid = z.uuid().transform((value) => value.toLowerCase());
export const PaymentOperationInputSchema = z
  .object({
    attemptId: uuid,
    kind: z.enum(['CREATE', 'PROCESS', 'CAPTURE', 'CANCEL_READER', 'CANCEL_INTENT']),
    key: identity,
    adapterVersion: identity,
  })
  .strict();
export const PaymentOperationCommandSchema = PaymentOperationInputSchema.extend({
  locationId: uuid,
  intent: PaymentReservationSchema,
  reference: identity.nullable(),
}).refine(
  (v) =>
    v.attemptId === v.intent.attemptId &&
    (v.kind === 'CREATE' ? v.reference === null : v.reference !== null),
  'Invalid operation binding',
);
export type PaymentOperationCommand = z.infer<typeof PaymentOperationCommandSchema>;
/** Sanitized authenticated transport receipt, not current checkout state or payment authority. */
export const PaymentOperationResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('INTENT'),
      reference: identity,
      state: z.enum(['PENDING', 'AUTHORIZED', 'CAPTURED', 'CANCELLED']),
      receivedCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      kind: z.literal('READER'),
      reference: identity,
      action: z.enum(['WAITING', 'IDLE']),
      failure: z.enum(['DECLINED', 'READER_UNAVAILABLE']).nullable(),
    })
    .strict(),
]);
export type PaymentOperationResult = z.infer<typeof PaymentOperationResultSchema>;

/**
 * The card reader as the terminals' header light shows it (M6-T05d). UNKNOWN when the
 * hub could not ask Stripe; never payment state.
 */
export const CardReaderStatusSchema = z
  .object({
    state: z.enum(['ONLINE', 'BUSY', 'OFFLINE', 'UNKNOWN']),
    checkedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type CardReaderStatus = z.infer<typeof CardReaderStatusSchema>;

/**
 * Hub checkout status from durable facts only (no network): what a payment screen
 * shows and which staff actions are possible now. Not payment authority by itself;
 * money moves only through the inbox/ledger after verified capture evidence.
 */
export const CheckoutStatusSchema = z
  .object({
    attemptId: uuid,
    orderId: uuid,
    state: z.enum(['RESERVED', 'CAPTURED', 'CANCELLED']),
    phase: z.enum([
      'CREATING',
      /** Another payment holds the reader; this one is presented when it is free (M6-T10b). */
      'READER_BUSY',
      'PRESENTING',
      'WAITING',
      /** The reader finished or was cleared without a decline and no payment shows yet. */
      'IDLE',
      'DECLINED',
      'READER_UNAVAILABLE',
      'AUTHORIZED',
      'CANCELLING',
      'CAPTURED',
      'CANCELLED',
    ]),
    /** PROCESS generations sent to the reader (1 = first presentation). */
    presentations: z.number().int().nonnegative(),
    /** Current presentation generation (1 + staff retries); a retry names the one it saw. */
    generation: z.number().int().positive(),
    baseCents: z.number().int().positive(),
    tipCents: z.number().int().nonnegative(),
    cancelRequested: z.boolean(),
    readerHeld: z.boolean(),
    /**
     * A proven decline on the latest presentation, this attempt still holds its reader,
     * its adapter is configured, no exception and no cancellation. Pass `generation`
     * back with the retry so a slow request cannot approve a later, unseen decline.
     */
    canRetry: z.boolean(),
    canCancel: z.boolean(),
    exception: z
      .enum(['RECONCILE_REQUIRED', 'CONFLICTING_RECEIPTS', 'CAPTURE_NOT_APPLIED'])
      .nullable(),
    lastObservedAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();
export type CheckoutStatus = z.infer<typeof CheckoutStatusSchema>;

/**
 * M6-T10b, a manager's "check with Stripe now": what Stripe answered for the payment
 * (null: it did not answer, or the hub has no intent for it) and the payment as it stands
 * after the hub acted on that answer. Nothing is ever marked by hand.
 */
export const CardCheckResultSchema = z
  .object({
    provider: z.enum(['PENDING', 'AUTHORIZED', 'CAPTURED', 'CANCELLED']).nullable(),
    status: CheckoutStatusSchema,
  })
  .strict();
export type CardCheckResult = z.infer<typeof CardCheckResultSchema>;

/**
 * M6-T10b, a manager's reader release. Refused unless the payment is final (PAYMENT_OPEN),
 * the reader reads idle right now (READER_NOT_IDLE), and no reader cancel could still land
 * (CANCEL_IN_FLIGHT: the hub stopped sending it; ask again at `retryAt`).
 */
export const ReaderReleaseResultSchema = z
  .object({
    released: z.boolean(),
    reason: z.enum([
      'RELEASED',
      'NOT_HELD',
      'PAYMENT_OPEN',
      'READER_NOT_IDLE',
      'CANCEL_IN_FLIGHT',
      'PROVIDER_UNREACHABLE',
      'CONFIGURATION_REQUIRED',
    ]),
    /** With CANCEL_IN_FLIGHT: when the release can succeed, if the reader is still idle. */
    retryAt: z.iso.datetime({ offset: true }).nullable(),
    status: CheckoutStatusSchema,
  })
  .strict();
export type ReaderReleaseResult = z.infer<typeof ReaderReleaseResultSchema>;

/**
 * A card payment a manager should look at (M6-T10a). Read-only: the reason says why it
 * is listed; nothing here changes the payment.
 * - EXCEPTION: the hub could not confirm it automatically (reconcile in Stripe).
 * - READER_HELD: finished, but the reader is not released yet (new payments wait).
 * - WAITING_LONG: still open after CARD_ATTENTION_WAIT_MS.
 * - OPEN: in progress.
 */
export const CardAttentionReasonSchema = z.enum([
  'EXCEPTION',
  'READER_HELD',
  'WAITING_LONG',
  'OPEN',
]);
export const CardAttentionItemSchema = z
  .object({
    reason: CardAttentionReasonSchema,
    status: CheckoutStatusSchema,
    displayNumber: z.number().int().min(1).nullable(),
    openedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export const CardAttentionSchema = z
  .object({
    items: z.array(CardAttentionItemSchema),
    /** More than CARD_ATTENTION_LIMIT attempts qualified; the most urgent are shown. */
    truncated: z.boolean(),
    /** Attempts the hub could not read (they need a look in the hub log). */
    unreadable: z.number().int().min(0),
  })
  .strict();
export type CardAttentionItem = z.infer<typeof CardAttentionItemSchema>;
export type CardAttention = z.infer<typeof CardAttentionSchema>;
/** An open card payment older than this is listed as WAITING_LONG. */
export const CARD_ATTENTION_WAIT_MS = 3 * 60_000;
/** A finished payment holding the reader is listed only after this long (normal release is quick). */
export const CARD_READER_HELD_GRACE_MS = 60_000;
/** The manager list shows at most this many card payments. */
export const CARD_ATTENTION_LIMIT = 50;

/**
 * POST /v1/card-checkouts (M6-T05a). The terminal names the order, the revision it
 * saw and its own attempt id (UUIDv7, local-first); the hub computes the balance due.
 * No amount or card data comes from the terminal.
 */
export const CardCheckoutStartRequestSchema = z
  .object({
    attemptId: uuid,
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
  })
  .strict();
export type CardCheckoutStartRequest = z.infer<typeof CardCheckoutStartRequestSchema>;

/** POST /v1/card-checkouts/:id/retry: the presentation generation the cashier saw. */
export const CardCheckoutRetryRequestSchema = z
  .object({ generation: z.number().int().positive() })
  .strict();
export type CardCheckoutRetryRequest = z.infer<typeof CardCheckoutRetryRequestSchema>;
