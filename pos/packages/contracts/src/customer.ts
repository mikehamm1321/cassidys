import { z } from 'zod';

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
    instructions: text(1000).default(''),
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
