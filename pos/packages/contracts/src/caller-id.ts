import { z } from 'zod';

export const CallerPresentationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('NUMBER'), phone: z.string().regex(/^\+[1-9]\d{1,14}$/) }).strict(),
  z.object({ kind: z.literal('WITHHELD') }).strict(),
  z.object({ kind: z.literal('UNAVAILABLE') }).strict(),
]);
export const IncomingCallInputSchema = z
  .object({
    externalId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    lineLabel: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((value) => {
        for (const character of value) {
          const code = character.charCodeAt(0);
          if (code < 32 || code === 127) return false;
        }
        return true;
      }),
    occurredAt: z.iso.datetime({ offset: true }),
    caller: CallerPresentationSchema,
  })
  .strict();
export type IncomingCallInput = z.infer<typeof IncomingCallInputSchema>;
export const IncomingCallSchema = IncomingCallInputSchema.extend({
  id: z.uuid(),
  locationId: z.uuid(),
  source: z.literal('SIMULATOR'),
  receivedAt: z.iso.datetime(),
});
export type IncomingCall = z.infer<typeof IncomingCallSchema>;
export const CallerMatchesSchema = z.object({
  customers: z.array(
    z.object({ id: z.uuid(), name: z.string(), version: z.number().int().positive() }),
  ),
  truncated: z.boolean(),
});
export const IncomingCallDetailsSchema = z.object({
  call: IncomingCallSchema,
  matches: CallerMatchesSchema,
});
export type IncomingCallDetails = z.infer<typeof IncomingCallDetailsSchema>;
export const RecentCallsSchema = z.object({
  calls: z.array(IncomingCallSchema),
  truncated: z.boolean(),
});
