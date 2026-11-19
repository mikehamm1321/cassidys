import { z } from 'zod';
import { maskCardNumbers } from './card-numbers';
import { CartModifierSchema, type Cart } from './cart';
import { MenuIdSchema, PortionSchema, SectionStyleSchema } from './menu';

const uuid = z.uuid().transform((v) => v.toLowerCase());
const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = (max: number) => z.string().trim().min(1).max(max);

/**
 * M8 (ADR-0015): an order placed on the shop's own website. The customer talks to the hosted
 * ordering service; the hub pulls the order from there and makes it a hub order exactly once.
 * These shapes are the whole contract between storefront, ordering service and hub.
 */

/**
 * A cart as a customer may send it: the staff cart without what only staff may say (a
 * manual discount), every list bounded, unknown fields refused. Anyone on the internet can
 * post this, so its size is the most the service will ever price.
 */
const StorefrontModifierSchema = CartModifierSchema.strict();
const StorefrontLineSchema = z
  .object({
    lineId: z.string().min(1).max(64).optional(),
    itemId: MenuIdSchema,
    variantId: MenuIdSchema,
    quantity: z.number().int().min(1).max(20).default(1),
    modifiers: z.array(StorefrontModifierSchema).max(40).default([]),
    sections: z
      .object({
        style: SectionStyleSchema,
        parts: z
          .array(
            z
              .object({
                portion: PortionSchema.exclude(['WHOLE']),
                itemId: MenuIdSchema,
                modifiers: z.array(StorefrontModifierSchema).max(40).default([]),
              })
              .strict(),
          )
          .min(2)
          .max(4),
      })
      .strict()
      .optional(),
    combo: z
      .object({ comboId: MenuIdSchema, instance: z.string().min(1).max(64), slotId: MenuIdSchema })
      .strict()
      .optional(),
    note: z.string().max(200).transform(maskCardNumbers).optional(),
  })
  .strict();
export const StorefrontCartSchema = z
  .object({
    lines: z.array(StorefrontLineSchema).max(40),
    couponCodes: z.array(z.string().min(1).max(40)).max(3).default([]),
    declinedComplimentary: z.array(MenuIdSchema).max(20).default([]),
  })
  .strict();
export type StorefrontCart = z.infer<typeof StorefrontCartSchema>;
/** A storefront cart is a cart the engine prices as it is (checked by the compiler). */
export const asCart = (cart: StorefrontCart): Cart => cart;

/** How a guest pays when no card is taken online: at the counter, or to the driver. */
export const OnlinePaymentChoiceSchema = z.enum(['AT_PICKUP', 'TO_DRIVER']);

/** The least the shop needs to make and hand over one order. */
export const OnlineCustomerSchema = z
  .object({
    name: text(80).transform(maskCardNumbers),
    /** E.164, e.g. +15035550100: the shop calls this number if something is wrong. */
    phone: z.string().regex(/^\+[1-9]\d{7,14}$/),
    email: z.email().max(200).optional(),
  })
  .strict();

export const OnlineAddressSchema = z
  .object({
    line1: text(200),
    line2: z.string().trim().max(200).default(''),
    city: text(100),
    region: text(100),
    postalCode: text(20),
    instructions: z.string().trim().max(500).default('').transform(maskCardNumbers),
  })
  .strict();

/** What the storefront sends to place an order. The service prices it; nothing here is trusted. */
export const OnlineOrderRequestSchema = z
  .object({
    cart: StorefrontCartSchema,
    fulfillment: z
      .object({
        type: z.enum(['PICKUP', 'DELIVERY']),
        /**
         * M8-T06b: wanted at this time instead of as soon as possible. The service checks it
         * (not too soon, not too far, the shop open then); the hub checks it again. The
         * order is priced when it is placed, as an order taken ahead at the counter is.
         */
        scheduledAt: z.iso.datetime().optional(),
        deliveryZoneId: MenuIdSchema.optional(),
        note: z.string().trim().max(500).transform(maskCardNumbers).optional(),
      })
      .strict(),
    customer: OnlineCustomerSchema,
    address: OnlineAddressSchema.optional(),
    payment: OnlinePaymentChoiceSchema,
    /**
     * M8-T07b: the customer ticked "Text me when the shop answers" for this order. Absent
     * (never `false` by default) when they did not, so a hub that predates the field still
     * reads the order. The service keeps it only while the hub says it can text; the hub
     * checks its own switch again before anything is queued.
     */
    textOptIn: z.boolean().optional(),
    /** The total the customer saw. A different price now is told to them, never charged silently. */
    expectedTotalCents: cents,
  })
  .strict()
  .superRefine((value, ctx) => {
    const delivery = value.fulfillment.type === 'DELIVERY';
    if (delivery !== (value.address !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['address'],
        message: 'A delivery needs an address; a pickup has none',
      });
    if ((value.payment === 'TO_DRIVER') !== delivery)
      ctx.addIssue({
        code: 'custom',
        path: ['payment'],
        message: 'Pay the driver on a delivery, at the counter on a pickup',
      });
  });
export type OnlineOrderRequest = z.infer<typeof OnlineOrderRequestSchema>;

/**
 * Where an online order stands on the ordering service.
 * RECEIVED: stored, the shop has not taken it yet. CLAIMED: the hub is creating it.
 * ACCEPTED / REFUSED: the hub's answer. EXPIRED: the shop did not take it in time; it never will.
 */
export const OnlineOrderStatusSchema = z.enum([
  'RECEIVED',
  'CLAIMED',
  'ACCEPTED',
  'REFUSED',
  'EXPIRED',
]);
export type OnlineOrderStatus = z.infer<typeof OnlineOrderStatusSchema>;

/** One order as the hub pulls it. */
export const OnlineOrderForHubSchema = z
  .object({
    id: uuid,
    receivedAt: z.iso.datetime(),
    status: z.enum(['RECEIVED', 'CLAIMED']),
    menuVersionId: uuid,
    quotedTotalCents: cents,
    request: OnlineOrderRequestSchema,
  })
  .strict();
export type OnlineOrderForHub = z.infer<typeof OnlineOrderForHubSchema>;

/** The hub's answer for one order it claimed. */
export const OnlineOrderResultSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('ACCEPTED'),
      hubOrderId: uuid,
      displayNumber: z.number().int().positive().nullable(),
      /** The hub's own total: the amount the customer pays. */
      totalCents: cents,
    })
    .strict(),
  z.object({ outcome: z.literal('REFUSED'), reason: text(200) }).strict(),
]);
export type OnlineOrderResult = z.infer<typeof OnlineOrderResultSchema>;

/** What the customer's status page reads. No other customer's data, no internals. */
export const OnlineOrderStatusViewSchema = z
  .object({
    orderId: uuid,
    status: OnlineOrderStatusSchema,
    fulfillmentType: z.enum(['PICKUP', 'DELIVERY']),
    /** The time the customer asked for; absent or null: as soon as possible. */
    scheduledAt: z.iso.datetime().nullable().optional(),
    totalCents: cents,
    displayNumber: z.number().int().positive().nullable(),
    refusedReason: z.string().nullable(),
  })
  .strict();
export type OnlineOrderStatusView = z.infer<typeof OnlineOrderStatusViewSchema>;

/** The answer to placing an order: its id and the secret that reads its status. */
export const OnlineOrderPlacedSchema = z
  .object({ orderId: uuid, statusToken: z.string().min(20), status: OnlineOrderStatusSchema })
  .strict();
export type OnlineOrderPlaced = z.infer<typeof OnlineOrderPlacedSchema>;
