import { z } from 'zod';
import { AddressLocationSchema } from './geocoding';
import { MenuIdSchema } from './menu';
import { QuoteResultSchema } from './quote';

export const DeliveryPreviewRequestSchema = z
  .object({ expectedRevision: z.number().int().positive() })
  .strict();
/**
 * Owner's note 9 (2026-11-25): the reasons that mean "the hub could not check this address"
 * (the lookup is off, found nothing, was too rough, or is unusable), as opposed to a refusal.
 * Staff may confirm one of these on the map (DeliveryAreaConfirmed).
 */
export const DeliveryUncheckedReasonSchema = z.enum([
  'ADDRESS_UNRESOLVED',
  'IMPRECISE_LOCATION',
  'LOCATION_UNRESOLVED',
  'INVALID_LOCATION',
]);
export type DeliveryUncheckedReason = z.infer<typeof DeliveryUncheckedReasonSchema>;
/** Note 9: what the hub keeps of a staff confirmation. No coordinates (ADR-0016). */
export const DeliveryStaffConfirmationSchema = z
  .object({
    reason: DeliveryUncheckedReasonSchema,
    addressId: z.uuid(),
    customerVersion: z.number().int().positive(),
  })
  .strict();
export type DeliveryStaffConfirmation = z.infer<typeof DeliveryStaffConfirmationSchema>;
export const DeliveryEligibilitySchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('MATCH'),
      zoneId: MenuIdSchema,
      zoneName: z.string(),
      feeCents: z.number().int().nonnegative(),
      minimumSubtotalCents: z.number().int().nonnegative(),
      /** Note 9: the hub could not check the address; staff confirmed it on the map. */
      confirmedByStaff: z.literal(true).optional(),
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
      /**
       * Note 9: staff may confirm this address on the map (a "could not check" reason, one
       * active zone, no active no-delivery shape). Absent: they may not.
       */
      confirmable: z.literal(true).optional(),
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
  /** Note 9: staff confirmed this address on the map; kept while the address stays the same. */
  staffConfirmation: DeliveryStaffConfirmationSchema.optional(),
});
export type DeliveryResolution = z.infer<typeof DeliveryResolutionSchema>;
