import { z } from 'zod';
/** INTERNAL verified provider fact; never accepted by a public client command route. */
export const ConfirmedCardCaptureSchema = z
  .object({
    status: z.literal('CAPTURED'),
    orderId: z.uuid(),
    expectedRevision: z.number().int().positive(),
    providerAccountId: z.string().trim().min(1).max(128),
    providerRef: z.string().trim().min(1).max(128),
    amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tipCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    capturedAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type ConfirmedCardCapture = z.infer<typeof ConfirmedCardCaptureSchema>;
export const ConfirmedCardSavedSchema = z
  .object({ commandId: z.uuid(), paymentId: z.uuid(), orderRevision: z.number().int().positive() })
  .strict();
