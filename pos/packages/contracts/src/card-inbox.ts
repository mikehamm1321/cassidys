import { z } from 'zod';
import {
  ConfirmedCardCaptureSchema,
  ConfirmedCardSavedSchema,
  PaymentProviderScopeSchema,
} from './confirmed-card';

/** INTERNAL: authenticated adapter output, never a browser/webhook request body. */
export const VerifiedCardObservationSchema = z
  .object({
    source: z.enum(['WEBHOOK', 'POLL', 'OPERATION']),
    eventRef: z.string().trim().min(1).max(255),
    capture: ConfirmedCardCaptureSchema.extend({ providerScope: PaymentProviderScopeSchema }),
    actor: z.object({ employeeId: z.uuid(), deviceId: z.uuid() }).strict(),
  })
  .strict();
export type VerifiedCardObservation = z.infer<typeof VerifiedCardObservationSchema>;
export const CardInboxFailureSchema = z.enum([
  'NOT_FOUND',
  'KEY_REUSED',
  'CONFLICT',
  'ORDER_UNAVAILABLE',
  'AMOUNT_EXCEEDS_DUE',
  'SETTLED',
  'CLOSED',
]);
export const CardInboxRecordSchema = z
  .object({
    id: z.uuid(),
    state: z.enum(['PENDING', 'APPLIED', 'EXCEPTION']),
    result: ConfirmedCardSavedSchema.nullable(),
    failureCode: CardInboxFailureSchema.nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.state === 'PENDING'
        ? value.result === null && value.failureCode === null
        : value.state === 'APPLIED'
          ? value.result !== null && value.failureCode === null
          : value.result === null && value.failureCode !== null,
    'Inbox result must match its state',
  );
export type CardInboxRecord = z.infer<typeof CardInboxRecordSchema>;
