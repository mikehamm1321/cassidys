import { z } from 'zod';

const IsoDateTime = z.iso.datetime({ offset: true });

/**
 * Q-93 (owner, 2026-11-23): a terminal keeps a reminder of a payment taken while the hub was
 * away (R-76) until a person removes it. Anyone signed in may remove one after being asked;
 * the removal is then told to the hub, which writes it in the activity log: who, when, which
 * order, and what the reminder said. Never money: nothing is recorded as paid by this.
 */
export const PaymentReminderRemovedSchema = z
  .object({
    /** The order the reminder was for; the hub may never have had it. */
    orderId: z.uuid(),
    method: z.enum(['CASH', 'CREDIT']),
    /** As the cashier entered it against the hub's total; null when no amount was shown. */
    amountCents: z.number().int().min(0).max(100_000_000).nullable(),
    takenAt: IsoDateTime,
    /** Who was signed in when the payment was taken ('' when not known). */
    takenBy: z.string().max(120),
    /** When the reminder was removed, on the terminal's clock. */
    removedAt: IsoDateTime,
    /** Who was signed in at the terminal when it was removed, as the terminal knew them. */
    removedBy: z.string().max(120),
    removedByEmployeeId: z.uuid().nullable(),
  })
  .strict();
export type PaymentReminderRemoved = z.infer<typeof PaymentReminderRemovedSchema>;

export const PaymentReminderRemovedResultSchema = z.object({ recorded: z.literal(true) });
export type PaymentReminderRemovedResult = z.infer<typeof PaymentReminderRemovedResultSchema>;
