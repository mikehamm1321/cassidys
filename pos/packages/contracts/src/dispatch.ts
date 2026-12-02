import { z } from 'zod';
import { OrderCustomerSchema, FulfillmentStatusSchema, PaymentStatusSchema } from './order';
import { AddressLocationSchema } from './geocoding';
import { CustomerPhoneSchema, CustomerAddressSchema } from './customer';
const Version = z.number().int().positive();
const StopSelection = z.object({ orderId: z.uuid(), expectedRevision: Version }).strict();
const FailureFields = {
  runId: z.uuid(),
  expectedVersion: Version,
  orderId: z.uuid(),
  expectedRevision: Version,
  reason: z.string().trim().min(1).max(200),
};
export const DispatchCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('REPORT_FAILURE'), ...FailureFields }).strict(),
  z
    .object({ type: z.literal('RESOLVE_RETRY'), ...FailureFields, foodReady: z.literal(true) })
    .strict(),
  z.object({ type: z.literal('RESOLVE_CANCEL'), ...FailureFields }).strict(),
  z
    .object({
      type: z.literal('DEPART'),
      runId: z.uuid(),
      shiftId: z.uuid(),
      expectedShiftVersion: Version,
      stops: z
        .array(StopSelection)
        .min(1)
        .max(3)
        .refine(
          (stops) => new Set(stops.map((s) => s.orderId)).size === stops.length,
          'Choose distinct orders',
        ),
    })
    .strict(),
  z
    .object({
      type: z.literal('DELIVER'),
      runId: z.uuid(),
      expectedVersion: Version,
      orderId: z.uuid(),
      expectedRevision: Version,
    })
    .strict(),
  z.object({ type: z.literal('RETURN'), runId: z.uuid(), expectedVersion: Version }).strict(),
]);
export type DispatchCommand = z.infer<typeof DispatchCommandSchema>;
export const DispatchSavedSchema = z.object({ runId: z.uuid(), version: Version });
export const DeliveryRunSchema = z.object({
  id: z.uuid(),
  locationId: z.uuid(),
  shiftId: z.uuid(),
  employeeId: z.uuid(),
  version: Version,
  status: z.enum(['DEPARTED', 'RETURNED']),
  departedAt: z.iso.datetime(),
  returnedAt: z.iso.datetime().nullable(),
  stops: z
    .array(
      z.object({
        orderId: z.uuid(),
        position: z.number().int().min(1).max(3),
        deliveredAt: z.iso.datetime().nullable(),
        failure: z
          .object({ reportedAt: z.iso.datetime(), reason: z.string() })
          .nullable()
          .optional(),
        resolution: z
          .object({
            outcome: z.enum(['RETRY', 'CANCEL']),
            resolvedAt: z.iso.datetime(),
            reason: z.string(),
          })
          .nullable()
          .optional(),
      }),
    )
    .min(1)
    .max(3),
});
export type DeliveryRun = z.infer<typeof DeliveryRunSchema>;
export const DispatchOrderSchema = z.object({
  id: z.uuid(),
  revision: Version,
  displayNumber: z.number().int().positive().nullable(),
  businessDate: z.iso.date().nullable(),
  fulfillmentStatus: FulfillmentStatusSchema,
  paymentStatus: PaymentStatusSchema,
  totalCents: z.number().int().nonnegative(),
  promisedAt: z.iso.datetime({ offset: true }).nullable(),
  lineCount: z.number().int().nonnegative(),
  note: z.string().nullable(),
  customer: OrderCustomerSchema.pick({ name: true })
    .extend({
      phone: CustomerPhoneSchema.omit({ id: true, primary: true }).optional(),
      address: CustomerAddressSchema.omit({ id: true, primary: true }).optional(),
    })
    .nullable(),
  zone: z.object({ id: z.string(), name: z.string() }).nullable(),
  location: AddressLocationSchema.nullable(),
});
export type DispatchOrder = z.infer<typeof DispatchOrderSchema>;
export const DispatchRunDetailSchema = z.object({
  run: DeliveryRunSchema,
  orders: z.array(DispatchOrderSchema).min(1).max(3),
});
export type DispatchRunDetail = z.infer<typeof DispatchRunDetailSchema>;
export const DispatchBoardSchema = z.object({
  asOf: z.iso.datetime(),
  readyOrders: z.array(DispatchOrderSchema).max(100),
  runs: z.array(DispatchRunDetailSchema).max(100),
  truncated: z.object({ orders: z.boolean(), runs: z.boolean() }),
});
export type DispatchBoard = z.infer<typeof DispatchBoardSchema>;
