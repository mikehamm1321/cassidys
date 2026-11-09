import { z } from 'zod';
/** Explicit namespace for new provider facts. Missing scope preserves legacy identity. */
export const PaymentProviderScopeSchema = z
  .object({
    provider: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    environment: z.enum(['TEST', 'LIVE']),
  })
  .strict();
export type PaymentProviderScope = z.infer<typeof PaymentProviderScopeSchema>;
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
    providerScope: PaymentProviderScopeSchema.optional(),
    attemptId: z
      .uuid()
      .transform((value) => value.toLowerCase())
      .optional(),
  })
  .strict();
export type ConfirmedCardCapture = z.infer<typeof ConfirmedCardCaptureSchema>;
export const ConfirmedCardSavedSchema = z
  .object({ commandId: z.uuid(), paymentId: z.uuid(), orderRevision: z.number().int().positive() })
  .strict();
