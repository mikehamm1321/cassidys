import { z } from 'zod';
import { CoordinatesSchema } from './geocoding';

/**
 * Wave 11 (w47, Q-67 item 6): address suggestions while a cashier types a street.
 *
 * POST /v1/address-suggestions (paired terminal, staff with CUSTOMER_VIEW, rate-limited per
 * device). The terminal sends only the text typed so far: never a customer id, name, phone or
 * note, so a stray field is refused rather than ignored. The hub adds the shop's own position
 * as a bias. No lookup service is chosen yet (Q-34): until one is, the answer is
 * NOT_CONFIGURED and the cashier types the address by hand.
 */
export const ADDRESS_SUGGEST_MIN_CHARS = 4;
export const ADDRESS_SUGGEST_MAX_CHARS = 200;
export const ADDRESS_SUGGEST_LIMIT = 5;

export const AddressSuggestRequestSchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(ADDRESS_SUGGEST_MIN_CHARS)
      .max(ADDRESS_SUGGEST_MAX_CHARS)
      .refine((value) => !value.includes('\u0000'), 'Text cannot contain a null character'),
  })
  .strict();
export type AddressSuggestRequest = z.infer<typeof AddressSuggestRequestSchema>;

const part = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((value) => !value.includes('\u0000'), 'Text cannot contain a null character');

/** One suggestion as structured fields that drop straight into the address form. */
export const AddressSuggestionSchema = z
  .object({
    line1: part(200).min(1),
    city: part(100),
    region: part(100),
    postalCode: part(20),
    coordinates: CoordinatesSchema.optional(),
  })
  .strict();
export type AddressSuggestion = z.infer<typeof AddressSuggestionSchema>;

export const AddressSuggestResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('OK'),
      suggestions: z.array(AddressSuggestionSchema).max(ADDRESS_SUGGEST_LIMIT),
    })
    .strict(),
  /** No lookup service on this hub: the form shows no suggestions and typing works as before. */
  z.object({ status: z.literal('NOT_CONFIGURED') }).strict(),
]);
export type AddressSuggestResponse = z.infer<typeof AddressSuggestResponseSchema>;
