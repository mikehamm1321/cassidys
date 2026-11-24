import { z } from 'zod';
import { FulfillmentSchema } from './order';
import { ComplimentaryLineSchema, PricedLineSchema } from './quote';

export const KitchenOrderSchema = z.object({
  displayNumber: z.number().int().positive(),
  fulfillment: FulfillmentSchema,
  lines: z.array(PricedLineSchema.pick({ lineId: true, quantity: true, kitchen: true })),
  complimentary: z.array(
    ComplimentaryLineSchema.pick({ ruleId: true, label: true, quantity: true, declined: true }),
  ),
});
export const KitchenActionSchema = z
  .object({
    ticketId: z.uuid(),
    expectedVersion: z.number().int().positive(),
    action: z.enum(['START', 'BUMP', 'RECALL']),
  })
  .strict();
export type KitchenAction = z.infer<typeof KitchenActionSchema>;
export const KitchenTicketSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  stationId: z.uuid(),
  revision: z.number().int(),
  version: z.number().int(),
  kind: z.enum(['ORIGINAL', 'MODIFIED', 'CANCELLED']),
  status: z.enum(['QUEUED', 'IN_PROGRESS', 'DONE', 'CANCELLED']),
  firedAt: z.string(),
  /**
   * When this order first reached this station (its earliest ticket). The screen sorts and
   * ages by it, so an edited order keeps its place. Absent from an older hub: use firedAt.
   */
  firstFiredAt: z.string().optional(),
  /** A cancelled ticket a cook has acknowledged ("Got it"); null until then. */
  acknowledgedAt: z.string().nullable().optional(),
  promisedAt: z.string().nullable(),
  timeZone: z.string().optional(),
  completedAt: z.string().nullable(),
  order: KitchenOrderSchema,
  changes: z.array(
    z.object({
      lineId: z.string(),
      quantity: z.number().int(),
      action: z.enum(['ADD', 'CHANGE', 'REMOVE']),
      kitchen: PricedLineSchema.shape.kitchen,
    }),
  ),
});
export const KitchenQueueSchema = z.object({
  station: z.object({ id: z.uuid(), name: z.string() }),
  serverTime: z.string(),
  truncated: z.boolean(),
  tickets: z.array(KitchenTicketSchema),
  allDay: z.array(z.object({ label: z.string(), quantity: z.number().int() })),
});
export type KitchenQueue = z.infer<typeof KitchenQueueSchema>;
export type KitchenTicket = z.infer<typeof KitchenTicketSchema>;
