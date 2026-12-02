import { z } from 'zod';
import { PaymentProviderScopeSchema } from './confirmed-card';
const uuid = z.uuid().transform((value) => value.toLowerCase());
const identity = z.string().trim().min(1).max(128);
export const ProviderBindingSchema = PaymentProviderScopeSchema.extend({
  accountId: identity,
  terminalLocationId: identity,
  readerId: identity,
});
export type ProviderBinding = z.infer<typeof ProviderBindingSchema>;
/** Internal hub intent. Binding comes from trusted configuration, never a browser. */
export const PaymentReservationSchema = z
  .object({
    attemptId: uuid,
    orderId: uuid,
    expectedRevision: z.number().int().positive(),
    baseCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    tipCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    currency: z.literal('usd'),
    captureMode: z.enum(['MANUAL', 'AUTOMATIC']),
    binding: ProviderBindingSchema,
  })
  .strict()
  .refine((v) => v.baseCents <= Number.MAX_SAFE_INTEGER - v.tipCents, 'Unsafe combined amount');
export type PaymentReservation = z.infer<typeof PaymentReservationSchema>;
export const ReservationContextSchema = z
  .object({
    key: identity,
    actor: z.object({ employeeId: uuid, deviceId: uuid }).strict(),
    canCollect: z.boolean(),
  })
  .strict();
export const CancelledAttemptProofSchema = z
  .object({ binding: ProviderBindingSchema, reference: identity, state: z.literal('CANCELLED') })
  .strict();
