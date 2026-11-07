import { z } from 'zod';
import {
  ChannelSchema,
  FulfillmentTypeSchema,
  MenuIdSchema,
  ModifierActionSchema,
  PortionSchema,
} from './menu';

/**
 * What every channel sends to be priced (POST /v1/orders/quote, order
 * creation, the AI agent). No prices anywhere in here: the engine owns them
 * (ADR-0004). `lineId`s are client-generated so errors can point at a line.
 */

export const CartModifierSchema = z.object({
  modifierId: MenuIdSchema,
  action: ModifierActionSchema.default('ADD'),
  portion: PortionSchema.default('WHOLE'),
  /** For SUBSTITUTE: the included topping being replaced. */
  replacesModifierId: MenuIdSchema.optional(),
  quantity: z.number().int().min(1).max(9).default(1),
});
export type CartModifier = z.infer<typeof CartModifierSchema>;

/** One side of a half-and-half pizza: which pizza (specialty or custom) and its own toppings. */
export const CartHalfSchema = z.object({
  itemId: MenuIdSchema,
  modifiers: z.array(CartModifierSchema).default([]),
});

export const CartLineSchema = z.object({
  lineId: z.string().min(1).max(64).optional(),
  itemId: MenuIdSchema,
  variantId: MenuIdSchema,
  quantity: z.number().int().min(1).max(99).default(1),
  /** Whole-pizza / standard-item modifiers; for half-and-half these apply to the WHOLE. */
  modifiers: z.array(CartModifierSchema).default([]),
  /** Present only for half-and-half pizzas; both halves share the line's variant (size). */
  halves: z.object({ LEFT: CartHalfSchema, RIGHT: CartHalfSchema }).optional(),
  /** Combo membership: which combo instance and slot this line fills. */
  combo: z
    .object({ comboId: MenuIdSchema, instance: z.string().min(1), slotId: MenuIdSchema })
    .optional(),
  note: z.string().max(200).optional(),
});
export type CartLine = z.infer<typeof CartLineSchema>;

export const CartSchema = z.object({
  lines: z.array(CartLineSchema).max(200),
  couponCodes: z.array(z.string().min(1)).max(5).default([]),
  /** Manual discount entered by staff; needs a manager above the policy threshold. */
  manualDiscount: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('PERCENT'),
        bps: z.number().int().min(1).max(10_000),
        reason: z.string().min(1),
      }),
      z.object({
        kind: z.literal('AMOUNT'),
        cents: z.number().int().min(1),
        reason: z.string().min(1),
      }),
    ])
    .optional(),
});
export type Cart = z.infer<typeof CartSchema>;

export const PricingContextSchema = z.object({
  locationId: z.string().min(1),
  /** When the order is priced; drives hours, price rules and coupon windows. ISO-8601 with offset. */
  at: z.iso.datetime({ offset: true }),
  channel: ChannelSchema,
  fulfillmentType: FulfillmentTypeSchema,
  /** IANA zone used to turn `at` into local day/time for hours, price rules and coupon windows. */
  timeZone: z.string().min(1).default('America/Los_Angeles'),
  deliveryZoneId: MenuIdSchema.optional(),
  customerId: z.string().optional(),
  isFirstOrder: z.boolean().default(false),
});
export type PricingContext = z.infer<typeof PricingContextSchema>;

export const QuoteRequestSchema = z.object({
  cart: CartSchema,
  context: PricingContextSchema.omit({ locationId: true }),
  /** Pin to a menu version (e.g. re-pricing an open order); defaults to the latest published. */
  menuVersionId: z.uuid().optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;
