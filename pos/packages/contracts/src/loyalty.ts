import { z } from 'zod';

/**
 * M8-T10a loyalty points: a ledger only (earn, take back after a refund, a manager's
 * correction). Nothing here buys anything yet: redemption waits for the owner's rules and will
 * be one more entry kind.
 *
 * Off by default (Q-63): nothing is earned until a manager switches it on. A customer earns
 * only after joining (a recorded yes: who recorded it and when); leaving stops earning and
 * keeps the history until the customer is erased.
 */

/** Highest points per dollar the setting accepts (a guard against a typo, not a policy). */
export const LOYALTY_MAX_POINTS_PER_DOLLAR = 100;
/** Largest single manager correction, either way. */
export const LOYALTY_MAX_ADJUST_POINTS = 100_000;

/** GET and PUT /v1/loyalty/settings (kept in `locations.settings.loyalty`). */
export const LoyaltySettingsSchema = z
  .object({
    /** Earn points on completed orders. False (the default) earns nothing. */
    enabled: z.boolean(),
    /**
     * Whole points per whole dollar of the order's subtotal after discounts, before tax, fees
     * and tips. $23.99 at 1 point per dollar earns 23 points.
     */
    pointsPerDollar: z.number().int().min(1).max(LOYALTY_MAX_POINTS_PER_DOLLAR),
  })
  .strict();
export type LoyaltySettings = z.infer<typeof LoyaltySettingsSchema>;

export const DEFAULT_LOYALTY_SETTINGS: LoyaltySettings = { enabled: false, pointsPerDollar: 1 };

/**
 * EARN: points for one completed order (at most one per order).
 * REVERSE: points taken back after a recorded refund (at most one per refund), or the whole
 *   earn of an order cancelled after the sale (`cause` ORDER_CANCELLED, at most one per order).
 * ADJUST: a manager's correction, with a reason.
 */
export const LoyaltyEntryKindSchema = z.enum(['EARN', 'REVERSE', 'ADJUST']);
export type LoyaltyEntryKind = z.infer<typeof LoyaltyEntryKindSchema>;

/** One ledger entry. Entries are never changed or removed (until the customer is erased). */
export const LoyaltyEntrySchema = z
  .object({
    id: z.uuid(),
    kind: LoyaltyEntryKindSchema,
    /** Signed: EARN positive, REVERSE zero or negative, ADJUST either way. */
    points: z.number().int(),
    orderId: z.uuid().nullable(),
    /** The order's number on the day, for staff (null for a correction or an unnumbered order). */
    orderNumber: z.number().int().nullable(),
    refundId: z.uuid().nullable(),
    /**
     * ADJUST only: why the manager changed the balance. Left out of the answer for someone
     * who may not make corrections (a cashier reading the balance).
     */
    reason: z.string().nullable().optional(),
    /** ADJUST only: the manager. Left out like `reason`. */
    employeeId: z.uuid().nullable().optional(),
    /** EARN: the cents counted (subtotal after discounts) and the rate used. */
    baseCents: z.number().int().nullable(),
    pointsPerDollar: z.number().int().nullable(),
    /** REVERSE: the refund and the order total it is measured against. */
    refundCents: z.number().int().nullable(),
    orderTotalCents: z.number().int().nullable(),
    /**
     * REVERSE: points the refund should have taken back but could not, because the balance
     * would have gone below zero. Zero otherwise.
     */
    clampedPoints: z.number().int().min(0),
    /**
     * REVERSE only: ORDER_CANCELLED when it takes back an order cancelled after the sale (no
     * refund: `refundId` and `refundCents` are null). Absent for a refund's reversal.
     */
    cause: z.enum(['ORDER_CANCELLED']).optional(),
    at: z.iso.datetime({ offset: true }),
  })
  .strict();
export type LoyaltyEntry = z.infer<typeof LoyaltyEntrySchema>;

export const LoyaltyMembershipActionSchema = z.enum(['JOIN', 'LEAVE']);
export type LoyaltyMembershipAction = z.infer<typeof LoyaltyMembershipActionSchema>;

/** One recorded yes (JOIN) or no (LEAVE): who recorded it and when. */
export const LoyaltyMembershipEventSchema = z
  .object({
    action: LoyaltyMembershipActionSchema,
    employeeId: z.uuid(),
    at: z.iso.datetime({ offset: true }),
  })
  .strict();
export type LoyaltyMembershipEvent = z.infer<typeof LoyaltyMembershipEventSchema>;

/** GET /v1/loyalty/customers/:id: the customer's balance and history, newest first. */
export const LoyaltyAccountSchema = z
  .object({
    customerId: z.uuid(),
    member: z.boolean(),
    /** When the current membership began; null when not a member. */
    joinedAt: z.iso.datetime({ offset: true }).nullable(),
    balance: z.number().int().min(0),
    entries: z.array(LoyaltyEntrySchema),
    memberships: z.array(LoyaltyMembershipEventSchema),
  })
  .strict();
export type LoyaltyAccount = z.infer<typeof LoyaltyAccountSchema>;

/** POST /v1/loyalty/customers/:id/adjust (Idempotency-Key required). */
export const LoyaltyAdjustRequestSchema = z
  .object({
    points: z
      .number()
      .int()
      .min(-LOYALTY_MAX_ADJUST_POINTS)
      .max(LOYALTY_MAX_ADJUST_POINTS)
      .refine((n) => n !== 0, 'Enter points to add or take away'),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();
export type LoyaltyAdjustRequest = z.infer<typeof LoyaltyAdjustRequestSchema>;

/**
 * What settling one order did. EARNED: an EARN was written now. ALREADY_EARNED: it was
 * written before. Every other outcome wrote no EARN, and says why. Reversals for recorded
 * refunds are written in any outcome where the order has an EARN (`written` lists them).
 */
export const LoyaltySettleOutcomeSchema = z.enum([
  'EARNED',
  'ALREADY_EARNED',
  'OFF',
  'NO_CUSTOMER',
  'NOT_JOINED',
  'NOTHING_TO_EARN',
]);
export type LoyaltySettleOutcome = z.infer<typeof LoyaltySettleOutcomeSchema>;

/** POST /v1/loyalty/orders/:id/settle. */
export const LoyaltySettleResultSchema = z
  .object({
    orderId: z.uuid(),
    customerId: z.uuid().nullable(),
    outcome: LoyaltySettleOutcomeSchema,
    /** Entries this call wrote (none on a repeat). */
    written: z.array(LoyaltyEntrySchema),
    /** The customer's balance afterwards; null when the order has no customer. */
    balance: z.number().int().min(0).nullable(),
  })
  .strict();
export type LoyaltySettleResult = z.infer<typeof LoyaltySettleResultSchema>;

/** The loyalty part of a customer's data export (M10-T08). */
export const LoyaltyExportSchema = z
  .object({
    member: z.boolean(),
    balance: z.number().int().min(0),
    memberships: z.array(LoyaltyMembershipEventSchema),
    entries: z.array(LoyaltyEntrySchema),
  })
  .strict();
export type LoyaltyExport = z.infer<typeof LoyaltyExportSchema>;
