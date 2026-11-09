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
