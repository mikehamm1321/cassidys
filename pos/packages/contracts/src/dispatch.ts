import { z } from 'zod';
const Version = z.number().int().positive();
const StopSelection = z.object({ orderId: z.uuid(), expectedRevision: Version }).strict();
export const DispatchCommandSchema = z.discriminatedUnion('type', [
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
      }),
    )
    .min(1)
    .max(3),
});
export type DeliveryRun = z.infer<typeof DeliveryRunSchema>;
