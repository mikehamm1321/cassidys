import { z } from 'zod';
import { maskCardNumbers } from './card-numbers';
import { LoyaltyExportSchema } from './loyalty';
import { CustomerMessageExportEntrySchema } from './customer-message';
import { CustomerCreditEntryKindSchema } from './customer-credit';

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((value) => !value.includes('\u0000'), 'Text cannot contain a null character');
export const CustomerFlagSchema = z.enum(['VIP', 'NO_DELIVERY']);
export const CustomerPhoneSchema = z
  .object({
    id: z.uuid(),
    label: text(60).default(''),
    number: z.string().regex(/^\+[1-9]\d{1,14}$/),
    primary: z.boolean().default(false),
  })
  .strict();
export const CustomerAddressSchema = z
  .object({
    id: z.uuid(),
    label: text(60).default(''),
    line1: text(200).min(1),
    line2: text(200).default(''),
    city: text(100).min(1),
    region: text(100).min(1),
    postalCode: text(20).min(1),
    country: z.string().regex(/^[A-Z]{2}$/),
    instructions: text(1000).default('').transform(maskCardNumbers),
    primary: z.boolean().default(false),
  })
  .strict();
export const CustomerInputSchema = z
  .object({
    name: text(200).min(1),
    notes: text(2000).default(''),
    flags: z.array(CustomerFlagSchema).max(2).default([]),
    phones: z.array(CustomerPhoneSchema).max(10).default([]),
    addresses: z.array(CustomerAddressSchema).max(20).default([]),
  })
  .strict()
  .superRefine((customer, ctx) => {
    const unique = (values: string[], path: string) => {
      if (new Set(values).size !== values.length)
        ctx.addIssue({ code: 'custom', path: [path], message: 'Remove duplicate entries' });
    };
    unique(customer.flags, 'flags');
    unique(
      customer.phones.map((p) => p.id),
      'phones',
    );
    unique(
      customer.phones.map((p) => p.number),
      'phones',
    );
    unique(
      customer.addresses.map((a) => a.id),
      'addresses',
    );
    for (const field of ['phones', 'addresses'] as const)
      if (customer[field].filter((entry) => entry.primary).length > 1)
        ctx.addIssue({ code: 'custom', path: [field], message: 'Choose only one primary entry' });
  });
export type CustomerInput = z.infer<typeof CustomerInputSchema>;
/** Entry form numbers are normalized by the hub before canonical validation/storage. */
export const CustomerWriteDetailsSchema = CustomerInputSchema.safeExtend({
  phones: z
    .array(CustomerPhoneSchema.extend({ number: z.string().trim().min(1).max(100) }))
    .max(10)
    .default([]),
});
export const CustomerSavedSchema = z.object({
  customerId: z.uuid(),
  version: z.number().int().positive(),
});
export type CustomerSaved = z.infer<typeof CustomerSavedSchema>;
export const CustomerSearchSchema = z.object({
  customers: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      version: z.number().int().positive(),
      phones: z.array(CustomerPhoneSchema),
      flags: z.array(CustomerFlagSchema),
    }),
  ),
  truncated: z.boolean(),
});
export type CustomerSearch = z.infer<typeof CustomerSearchSchema>;
export const CustomerSchema = z
  .object({
    id: z.uuid(),
    locationId: z.uuid(),
    version: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    details: CustomerInputSchema,
  })
  .strict();
export type Customer = z.infer<typeof CustomerSchema>;

/** M10-T08 erasure (ADR-0013). A code, never free text: a typed reason could hold the name. */
export const CustomerErasureReasonSchema = z.enum(['CUSTOMER_REQUEST', 'OWNER_DECISION']);
export type CustomerErasureReason = z.infer<typeof CustomerErasureReasonSchema>;
export const CustomerEraseRequestSchema = z
  .object({ reason: CustomerErasureReasonSchema })
  .strict();
export const CustomerErasureSchema = z
  .object({
    customerId: z.uuid(),
    ordersRedacted: z.number().int().nonnegative(),
    erasedAt: z.iso.datetime(),
    alreadyErased: z.boolean(),
  })
  .strict();
export type CustomerErasure = z.infer<typeof CustomerErasureSchema>;

/**
 * ADR-0019: one customer credit entry as a data export shows it: every entry, its reason, and
 * staff as ids (as the loyalty export shows them).
 */
export const CustomerCreditExportEntrySchema = z
  .object({
    id: z.uuid(),
    kind: CustomerCreditEntryKindSchema,
    /** Signed whole cents: GRANT and RETURN add, REMOVE and USE take away. */
    cents: z.number().int(),
    orderId: z.uuid().nullable(),
    orderNumber: z.number().int().nullable(),
    /** GRANT and REMOVE: the manager's words. */
    reason: z.string().nullable(),
    /** GRANT and REMOVE: who was signed in, and the manager whose PIN approved it. */
    employeeId: z.uuid().nullable(),
    approvedByEmployeeId: z.uuid().nullable(),
    at: z.iso.datetime(),
  })
  .strict();
export type CustomerCreditExportEntry = z.infer<typeof CustomerCreditExportEntrySchema>;

/** ADR-0019: the credit part of a customer's data export, newest entry first. */
export const CustomerCreditsExportSchema = z
  .object({
    balanceCents: z.number().int().min(0),
    entries: z.array(CustomerCreditExportEntrySchema),
  })
  .strict();
export type CustomerCreditsExport = z.infer<typeof CustomerCreditsExportSchema>;

/** M10-T08 export: everything the hub holds about one customer. */
export const CustomerExportSchema = z
  .object({
    exportedAt: z.iso.datetime(),
    customer: CustomerSchema,
    orders: z.array(
      z
        .object({
          orderId: z.uuid(),
          displayNumber: z.number().int().nullable(),
          businessDate: z.string().nullable(),
          type: z.string(),
          status: z.string(),
          paymentStatus: z.string(),
          totalCents: z.number().int().nullable(),
          createdAt: z.iso.datetime(),
          recorded: z
            .object({
              customer: z.unknown(),
              deliveryLocation: z.unknown(),
              note: z.string().nullable(),
              /** Notes typed on single items ("no onions"); the hub always sends it. */
              itemNotes: z
                .array(z.object({ lineId: z.string().nullable(), note: z.string() }).strict())
                .optional(),
            })
            .strict(),
        })
        .strict(),
    ),
    aiCalls: z.array(
      z
        .object({
          orderId: z.uuid(),
          callerName: z.string().nullable(),
          callerPhone: z.string().nullable(),
          /** A web customer's typed delivery address (M8), as kept beside the order. */
          callerAddress: z.unknown().optional(),
          at: z.iso.datetime(),
        })
        .strict(),
    ),
    /**
     * M7-T11 AI call transcripts: the redacted lines as the hub stores them, for the calls
     * erasure would remove with this customer (the hub always sends it).
     */
    aiTranscripts: z
      .array(
        z
          .object({
            orderId: z.uuid(),
            storedAt: z.iso.datetime(),
            deleteAfter: z.iso.datetime(),
            // The ai-transcript line shape, written out: importing it would loop back here
            // through ./ai and ./order.
            lines: z.array(
              z.object({ speaker: z.enum(['CALLER', 'AGENT']), text: z.string() }).strict(),
            ),
          })
          .strict(),
      )
      .optional(),
    callerId: z.array(
      z.object({ at: z.iso.datetime(), line: z.string(), caller: z.unknown() }).strict(),
    ),
    /** M8-T10a: loyalty consent log, balance and ledger (the hub always sends it). */
    loyalty: LoyaltyExportSchema.optional(),
    /** M8-T07: order texts queued to their numbers (the hub always sends it). */
    customerMessages: z.array(CustomerMessageExportEntrySchema).optional(),
    /** ADR-0019: the customer's credit balance and every entry (the hub always sends it). */
    customerCredits: CustomerCreditsExportSchema.optional(),
  })
  .strict();
export type CustomerExport = z.infer<typeof CustomerExportSchema>;
