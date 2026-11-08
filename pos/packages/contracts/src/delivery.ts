import { z } from 'zod';
import { AddressLocationSchema } from './geocoding';
import { MenuIdSchema } from './menu';
import { QuoteResultSchema } from './quote';

export const DeliveryPreviewRequestSchema = z
  .object({ expectedRevision: z.number().int().positive() })
  .strict();
export const DeliveryEligibilitySchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('MATCH'),
      zoneId: MenuIdSchema,
      zoneName: z.string(),
      feeCents: z.number().int().nonnegative(),
      minimumSubtotalCents: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ status: z.literal('OUTSIDE') }).strict(),
  z.object({ status: z.literal('AMBIGUOUS'), zoneIds: z.array(MenuIdSchema).min(2) }).strict(),
  z
    .object({
      status: z.literal('BLOCKED'),
      reason: z.enum([
        'CUSTOMER_REQUIRED',
        'ADDRESS_REQUIRED',
        'NO_DELIVERY',
        'ZONE_CONFIGURATION',
        'ADDRESS_UNRESOLVED',
        'IMPRECISE_LOCATION',
        'LOCATION_UNRESOLVED',
        'INVALID_LOCATION',
      ]),
    })
    .strict(),
]);
export const DeliveryPreviewSchema = z
  .object({
    orderId: z.uuid(),
    orderRevision: z.number().int().positive(),
    menuVersionId: z.uuid(),
    checkedAt: z.iso.datetime(),
    eligibility: DeliveryEligibilitySchema,
    location: AddressLocationSchema.nullable(),
    quote: QuoteResultSchema.nullable(),
    notices: z.array(z.string()),
  })
  .strict();
export type DeliveryPreview = z.infer<typeof DeliveryPreviewSchema>;
/** Hub evidence stored with the order revision; never supplied by a terminal. */
export const DeliveryResolutionSchema = DeliveryPreviewSchema.omit({
  orderId: true,
  orderRevision: true,
  quote: true,
}).extend({
  customerId: z.uuid().optional(),
  customerVersion: z.number().int().positive().optional(),
  addressId: z.uuid().optional(),
});
export type DeliveryResolution = z.infer<typeof DeliveryResolutionSchema>;
