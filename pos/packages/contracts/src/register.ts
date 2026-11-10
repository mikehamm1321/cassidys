import { z } from 'zod';

const uuid = z.uuid().transform((v) => v.toLowerCase());

/**
 * M6-T11: the register's cash drawer. It is opened through the drawer port of a printer
 * (BLUEPRINT §12.3), only for a reason on record:
 * - NO_SALE: staff pressed "No sale" (the shop uses it all day, Q-55): who and when is logged.
 * - CASH_PAYMENT / CREDIT_PAYMENT: a payment was recorded at this terminal (the card slip
 *   goes into the register, as on SP-1).
 * - CASH_RETURNED: a cash payment was undone because the money was given back.
 */
export const DrawerOpenReasonSchema = z.enum([
  'NO_SALE',
  'CASH_PAYMENT',
  'CREDIT_PAYMENT',
  'CASH_RETURNED',
]);
export type DrawerOpenReason = z.infer<typeof DrawerOpenReasonSchema>;

/**
 * What the hub knows about one request to open the drawer. QUEUED and SENDING are still on
 * their way. SENT: the printer took the command (the hub cannot see the drawer itself).
 * EXPIRED: it could not be sent within a few seconds and never will be, so a drawer never
 * opens late with nobody standing at it. FAILED: the printer refused before anything was
 * sent. UNKNOWN: the connection broke while sending; never sent again.
 */
export const DrawerOpenStatusSchema = z.enum([
  'QUEUED',
  'SENDING',
  'SENT',
  'EXPIRED',
  'FAILED',
  'UNKNOWN',
]);
export type DrawerOpenStatus = z.infer<typeof DrawerOpenStatusSchema>;

/**
 * This terminal's register: which printer its cash drawer is plugged into, if any.
 * `usable`: that printer is turned on and of a kind the drawer can be opened through.
 */
export const RegisterStateSchema = z
  .object({
    drawer: z
      .object({ printerId: uuid, printerName: z.string(), usable: z.boolean() })
      .strict()
      .nullable(),
  })
  .strict();
export type RegisterState = z.infer<typeof RegisterStateSchema>;

/** A manager says which printer this terminal's drawer hangs on; null: this terminal has none. */
export const SetRegisterDrawerRequestSchema = z.object({ printerId: uuid.nullable() }).strict();
export type SetRegisterDrawerRequest = z.infer<typeof SetRegisterDrawerRequestSchema>;

/**
 * "No sale": open the drawer without a payment. `overrideId` is an approval (the PIN of
 * someone who may open the register) for exactly one opening from this terminal, for staff
 * who may not open it themselves.
 */
export const NoSaleRequestSchema = z
  .object({
    note: z.string().trim().min(1).max(200).optional(),
    overrideId: uuid.optional(),
  })
  .strict();
export type NoSaleRequest = z.infer<typeof NoSaleRequestSchema>;

export const NoSaleResultSchema = z
  .object({ drawerOpenId: uuid, requestedAt: z.iso.datetime(), printerName: z.string() })
  .strict();
export type NoSaleResult = z.infer<typeof NoSaleResultSchema>;
