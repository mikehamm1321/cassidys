import { z } from 'zod';

/**
 * Customer credits (ADR-0019; the owner, 2026-11-24: "for credits on customer files, I want
 * the system to track and apply them with manager codes, for example a burnt pizza they get a
 * credit on their account").
 *
 * A credit is dollars kept on a customer's file, in whole cents. It is a ledger, like loyalty
 * points: every grant, removal, use and return is its own entry and the balance is their sum,
 * never below zero. A manager's PIN approves each grant, each removal, and each time credit
 * pays for an order.
 *
 * On an order it is a PAYMENT (the owner, 2026-11-24: "Full payment"): a third kind of
 * recorded payment beside Cash and Credit, with its own request (`tender.ts`,
 * `RecordCustomerCreditRequestSchema`; `RecordedTenderSchema` stays Cash or Credit, since a
 * refund and a correction name that one). The price and the tax are those of the full order;
 * the credit pays part or all of the total. No change is given and nothing goes in the cash
 * drawer.
 *
 * The rules in full: docs/specifications/CUSTOMER_CREDITS.md.
 */

/**
 * GRANT: a manager gives credit, with a reason. REMOVE: a manager takes credit back off the
 * file, with a reason (a mistake, a credit given twice). USE: a recorded payment by credit on
 * an order. RETURN: that payment taken back (undone, or the order was cancelled).
 */
export const CUSTOMER_CREDIT_ENTRY_KINDS = ['GRANT', 'REMOVE', 'USE', 'RETURN'] as const;
export const CustomerCreditEntryKindSchema = z.enum(CUSTOMER_CREDIT_ENTRY_KINDS);
export type CustomerCreditEntryKind = z.infer<typeof CustomerCreditEntryKindSchema>;

/** The most one grant or removal can ever be: a guard against a typo, not the shop's limit. */
export const CUSTOMER_CREDIT_HARD_MAX_CENTS = 100_000;
/**
 * The usual limit for one grant unless the hub is told otherwise ($100.00). The owner,
 * 2026-11-24: "limit $100 or custom with manager code approval": a grant above it is not
 * refused; the manager's PIN approves it knowing it is above the limit.
 */
export const CUSTOMER_CREDIT_DEFAULT_MAX_GRANT_CENTS = 10_000;
export const CUSTOMER_CREDIT_REASON_MAX = 200;
/** How many entries a customer's credit page lists, newest first. */
export const CUSTOMER_CREDIT_ENTRIES_LIMIT = 100;

const StaffNameSchema = z.object({ id: z.uuid(), displayName: z.string() });

export const CustomerCreditEntrySchema = z.object({
  id: z.uuid(),
  kind: CustomerCreditEntryKindSchema,
  /** Signed whole cents: a GRANT or a RETURN adds, a REMOVE or a USE takes away. Never 0. */
  cents: z.number().int(),
  /** USE and RETURN: the order paid. GRANT: the order it makes good, when one was named. */
  orderId: z.uuid().nullable(),
  /** That order's number as staff know it ("#1042"), when there is an order. */
  orderNumber: z.number().int().nullable(),
  /** GRANT and REMOVE: why, in the manager's words. USE and RETURN: null. */
  reason: z.string().nullable(),
  /** GRANT and REMOVE: who was signed in at the terminal. */
  enteredBy: StaffNameSchema.nullable(),
  /** GRANT and REMOVE: the manager whose PIN approved it. */
  approvedBy: StaffNameSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type CustomerCreditEntry = z.infer<typeof CustomerCreditEntrySchema>;

/** GET /v1/customers/:customerId/credits (CUSTOMER_VIEW). */
export const CustomerCreditsSchema = z.object({
  customerId: z.uuid(),
  /** What is on the file now: the sum of every entry. */
  balanceCents: z.number().int().min(0),
  /** Newest first, at most CUSTOMER_CREDIT_ENTRIES_LIMIT. */
  entries: z.array(CustomerCreditEntrySchema).max(CUSTOMER_CREDIT_ENTRIES_LIMIT),
  /** The usual limit for one grant on this hub (CUSTOMER_CREDIT_MAX_GRANT_CENTS). */
  maxGrantCents: z.number().int().min(1).max(CUSTOMER_CREDIT_HARD_MAX_CENTS),
});
export type CustomerCredits = z.infer<typeof CustomerCreditsSchema>;

const reason = z.string().trim().min(1).max(CUSTOMER_CREDIT_REASON_MAX);
const cents = z.number().int().min(1).max(CUSTOMER_CREDIT_HARD_MAX_CENTS);
/** A manager's approval of exactly this change (POST /v1/auth/override, CUSTOMER_CREDIT). */
const overrideId = z.uuid().optional();

/**
 * POST /v1/customers/:customerId/credits (Idempotency-Key). Always needs a manager's PIN:
 * without `overrideId` the hub answers 403 PERMISSION_DENIED with the challenge to approve,
 * whoever is signed in, and says whether the amount is above the usual limit
 * (details `overLimit`, `maxGrantCents`).
 */
export const GrantCustomerCreditRequestSchema = z
  .object({
    cents,
    reason,
    /** The order that went wrong, when the credit is for one (it must be this customer's). */
    orderId: z.uuid().optional(),
    overrideId,
  })
  .strict();
export type GrantCustomerCreditRequest = z.infer<typeof GrantCustomerCreditRequestSchema>;

/** POST /v1/customers/:customerId/credits/remove (Idempotency-Key). A manager's PIN, as above. */
export const RemoveCustomerCreditRequestSchema = z.object({ cents, reason, overrideId }).strict();
export type RemoveCustomerCreditRequest = z.infer<typeof RemoveCustomerCreditRequestSchema>;

/** The answer to a grant or a removal. */
export const CustomerCreditChangeSchema = z.object({
  entryId: z.uuid(),
  balanceCents: z.number().int().min(0),
});
export type CustomerCreditChange = z.infer<typeof CustomerCreditChangeSchema>;

/**
 * Hub error codes of this feature (HTTP status in brackets), so every screen names them alike.
 * - CUSTOMER_CREDIT_SHORT (409): the file does not hold that much; details { balanceCents }.
 * - CUSTOMER_CREDIT_NEEDS_CUSTOMER (422): paying by credit an order with no customer from the
 *   file.
 * - CUSTOMER_CREDIT_IN_USE (409): the order's customer cannot change while a payment by
 *   credit stands on it.
 */
export const CUSTOMER_CREDIT_ERROR_CODES = [
  'CUSTOMER_CREDIT_SHORT',
  'CUSTOMER_CREDIT_NEEDS_CUSTOMER',
  'CUSTOMER_CREDIT_IN_USE',
] as const;
export type CustomerCreditErrorCode = (typeof CUSTOMER_CREDIT_ERROR_CODES)[number];

/** What a payment by credit is called on screens, receipts and reports. */
export const CUSTOMER_CREDIT_LABEL = 'Customer credit';
