import { z } from 'zod';

export const DriverAvailabilitySchema = z.enum(['AVAILABLE', 'UNAVAILABLE']);
export const DriverShiftCommandSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('OPEN'),
      shiftId: z.uuid(),
      employeeId: z.uuid(),
      bankCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      type: z.literal('AVAILABILITY'),
      shiftId: z.uuid(),
      expectedVersion: z.number().int().positive(),
      availability: DriverAvailabilitySchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('CLOSE'),
      shiftId: z.uuid(),
      expectedVersion: z.number().int().positive(),
    })
    .strict(),
]);
export type DriverShiftCommand = z.infer<typeof DriverShiftCommandSchema>;
export const DriverShiftSavedSchema = z.object({
  shiftId: z.uuid(),
  version: z.number().int().positive(),
});
export const DriverShiftSchema = z.object({
  id: z.uuid(),
  locationId: z.uuid(),
  employeeId: z.uuid(),
  version: z.number().int().positive(),
  status: z.enum(['OPEN', 'CLOSED']),
  availability: DriverAvailabilitySchema,
  bankCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  openedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
});
export type DriverShift = z.infer<typeof DriverShiftSchema>;
export const DriverRosterSchema = z.object({
  drivers: z.array(
    z.object({
      employeeId: z.uuid(),
      name: z.string(),
      eligible: z.boolean(),
      /** Q-82: has an open time-clock entry (a break still counts). */
      clockedIn: z.boolean().optional(),
      shift: z
        .object({
          id: z.uuid(),
          availability: DriverAvailabilitySchema,
          version: z.number().int().positive(),
          activeRunId: z.uuid().nullable().optional(),
          cashSettled: z.boolean().optional(),
          /** Q-82: a starting cash bank was issued for this shift. */
          bankIssued: z.boolean().optional(),
        })
        .nullable(),
    }),
  ),
  truncated: z.boolean(),
});
