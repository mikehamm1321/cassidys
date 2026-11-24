import { z } from 'zod';

/**
 * Customer credits (ADR-0019; the owner, 2026-11-24: "for credits on customer files, I want
 * the system to track and apply them with manager codes, for example a burnt pizza they get a
 * credit on their account").
 *
 * A credit is dollars kept on a customer's file, in whole cents. It is a ledger, like loyalty
 * points: every grant, removal, use and return is its own entry and the balance is their sum,
 * never below zero. A manager's PIN approves each grant and each removal, and each time credit
 * is put on an order (see `Cart.customerCredit`). On an order it is an adjustment of kind
 * `CUSTOMER_CREDIT`: it comes off like a discount and is never a payment (no tender, no change
 * given, nothing in the cash drawer).
 *
 * The rules in full: docs/specifications/CUSTOMER_CREDITS.md.
 */

/**
 * GRANT: a manager gives credit, with a reason. REMOVE: a manager takes credit back off the
 * file, with a reason (a mistake, a credit given twice). USE: an order that has been sent
 * takes credit. RETURN: that order gives some or all of it back (it was cancelled, or changed
 * so that it uses less).
 */
export const CUSTOMER_CREDIT_ENTRY_KINDS = ['GRANT', 'REMOVE', 'USE', 'RETURN'] as const;
export const CustomerCreditEntryKindSchema = z.enum(CUSTOMER_CREDIT_ENTRY_KINDS);
export type CustomerCreditEntryKind = z.infer<typeof CustomerCreditEntryKindSchema>;

/** The most one grant or removal can ever be: a guard against a typo, not the shop's limit. */
export const CUSTOMER_CREDIT_HARD_MAX_CENTS = 100_000;
/** The most credit one order can be asked to take: a guard against a typo. */
export const CUSTOMER_CREDIT_ORDER_MAX_CENTS = 1_000_000;
/** The shop's own limit for one grant unless the hub is told otherwise ($100.00). */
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
  /** USE and RETURN: the order. GRANT: the order it makes good, when one was named. */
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
  /** What is on the file now: the sum of every entry. Credit on a draft is not taken yet. */
  balanceCents: z.number().int().min(0),
  /** Newest first, at most CUSTOMER_CREDIT_ENTRIES_LIMIT. */
  entries: z.array(CustomerCreditEntrySchema).max(CUSTOMER_CREDIT_ENTRIES_LIMIT),
  /** The most one grant may be on this hub (CUSTOMER_CREDIT_MAX_GRANT_CENTS). */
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
 * whoever is signed in.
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
 * - CUSTOMER_CREDIT_OVER_LIMIT (422): one grant above the hub's limit; details { maxGrantCents }.
 * - CUSTOMER_CREDIT_SHORT (409): the file does not hold that much; details { balanceCents }.
 * - CUSTOMER_CREDIT_NEEDS_CUSTOMER (422): credit on an order with no customer from the file.
 * - CUSTOMER_CREDIT_IN_USE (409): the order's customer cannot change while it carries credit.
 * - CUSTOMER_CREDIT_STAFF_ONLY (422): credit on an order that did not come from staff.
 */
export const CUSTOMER_CREDIT_ERROR_CODES = [
  'CUSTOMER_CREDIT_OVER_LIMIT',
  'CUSTOMER_CREDIT_SHORT',
  'CUSTOMER_CREDIT_NEEDS_CUSTOMER',
  'CUSTOMER_CREDIT_IN_USE',
  'CUSTOMER_CREDIT_STAFF_ONLY',
] as const;
export type CustomerCreditErrorCode = (typeof CUSTOMER_CREDIT_ERROR_CODES)[number];

/** The label of the adjustment on tickets, receipts and reports. */
export const CUSTOMER_CREDIT_LABEL = 'Customer credit';
