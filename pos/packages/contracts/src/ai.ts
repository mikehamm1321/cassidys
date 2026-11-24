import { z } from 'zod';
import { maskCardNumbers } from './card-numbers';
import {
  DayOfWeekSchema,
  ItemKindSchema,
  ModifierActionSchema,
  PortionSchema,
  SectionStyleSchema,
  TierSchema,
  TimeOfDaySchema,
} from './menu';
import { CartLineSchema, CartModifierSchema, CartSchema } from './cart';
import { FulfillmentSchema } from './order';
import { PricingErrorCodeSchema, QuoteResultSchema } from './quote';

/**
 * The menu as the AI phone agent reads it (M7-T01, BLUEPRINT §11.2
 * `GET /v1/integrations/ai/menu-schema`). Derived from the published menu for the
 * AI_PHONE channel: names, aliases, sizes, options with their allowed actions and
 * portions, choice rules and availability. Prices are for reading back to a caller
 * only; the hub prices every order (ADR-0004), so the agent quotes through the hub.
 * Cache it with the ETag the response carries.
 */
export const AI_MENU_SCHEMA_VERSION = 'ai-menu/v1' as const;

const Id = z.string().min(1);

export const AiMenuOptionSchema = z
  .object({
    id: Id,
    name: z.string().min(1),
    /** Spoken alternatives (M7-T02 fills these from the admin alias table). */
    aliases: z.array(z.string().min(1)),
    available: z.boolean(),
    /** Size ids of this item the option is offered on; omitted = every size. */
    sizeIds: z.array(Id).optional(),
    /** What a caller may ask for with this option on this item. */
    actions: z.array(ModifierActionSchema),
    /** Parts of a whole (unsplit) pizza it may go on; ["WHOLE"] when it cannot be split. */
    portions: z.array(PortionSchema),
    /** Substitution tier: a swap may be refused for a higher tier (policy). */
    tier: TierSchema,
    /** With SUBSTITUTE: the included options it may replace (send one as replacesModifierId). */
    replacesOptionIds: z.array(Id).optional(),
    /** Price for each size id, for reading back only. */
    priceCentsBySize: z.record(Id, z.number().int().min(0)),
  })
  .strict();

export const AiMenuChoiceSchema = z
  .object({
    id: Id,
    name: z.string().min(1),
    /** The caller must end up with at least this many (defaults count when nothing is chosen). */
    minSelect: z.number().int().min(0),
    /** Most options that may be added (removals do not count); null = no maximum. */
    maxSelect: z.number().int().min(1).nullable(),
    /** Options that come with the item; choosing any option in the group replaces them. */
    defaultOptionIds: z.array(Id),
    /** True for toppings: options may go on part of the pizza or inside a split section. */
    toppings: z.boolean(),
    /**
     * Ask this choice only when one of these option ids (from another choice of the same
     * item) is ordered, such as a sandwich's dressing with a side salad. Absent = always.
     */
    requiresOptionIds: z.array(Id).min(1).optional(),
    options: z.array(AiMenuOptionSchema),
  })
  .strict();

export const AiMenuSizeSchema = z
  .object({
    id: Id,
    /** Shared size key: every section of a split pizza must come in the same size key. */
    sizeKey: Id,
    name: z.string().min(1),
    priceCents: z.number().int().min(0),
    /** False for sizes sold whole only (no halves). */
    splittable: z.boolean(),
  })
  .strict();

export const AiMenuItemSchema = z
  .object({
    id: Id,
    name: z.string().min(1),
    aliases: z.array(z.string().min(1)),
    category: z.string().min(1),
    kind: ItemKindSchema,
    description: z.string().optional(),
    /** False = out of stock right now (86'd): tell the caller, do not order it. */
    available: z.boolean(),
    sizes: z.array(AiMenuSizeSchema).min(1),
    choices: z.array(AiMenuChoiceSchema),
    /** Specialty pizzas: option ids already on it (removing one gives no credit). */
    includedOptionIds: z.array(Id),
  })
  .strict();

export const AiMenuSchemaSchema = z
  .object({
    schemaVersion: z.literal(AI_MENU_SCHEMA_VERSION),
    locationId: Id,
    /** Pin carts and quotes to this menu version. */
    menuVersionId: Id,
    version: z.number().int().min(1),
    publishedAt: z.iso.datetime({ offset: true }),
    /** `placeholder` until the owner verified prices (M2-T17): never promise them as final. */
    menuStatus: z.enum(['placeholder', 'verified']),
    currency: z.literal('USD'),
    /** How a pizza may be split and the sections of each style (ADR-0011). */
    sectionStyles: z.partialRecord(SectionStyleSchema, z.array(PortionSchema)),
    items: z.array(AiMenuItemSchema),
    /** Plain rules the agent must follow, in the order given. */
    rules: z.array(z.string().min(1)),
  })
  .strict();

export type AiMenuSchema = z.infer<typeof AiMenuSchemaSchema>;
export type AiMenuItem = z.infer<typeof AiMenuItemSchema>;
export type AiMenuOption = z.infer<typeof AiMenuOptionSchema>;

// ---- AI order routes (M7-T03b) ------------------------------------------------------

/** The agent's own id for one order (its call id), unique per integration key. */
export const AiExternalOrderIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,80}$/, 'letters, digits and . _ : - only, at most 80');

/** Who called, as the agent heard it; staff confirm it before the order is sent. */
export const AiOrderCallerSchema = z
  .object({
    name: z.string().trim().min(1).max(60).transform(maskCardNumbers).optional(),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9 ()-]{7,20}$/, 'a phone number')
      .optional(),
  })
  .strict();

/** An AI cart line: like a counter line, but unknown fields (a price, say) are refused. */
export const AiCartLineSchema = CartLineSchema.extend({
  modifiers: z.array(CartModifierSchema.strict()).default([]),
}).strict();
/**
 * An AI cart: at least one line, and no staff-only money fields. A manual discount is a
 * staff decision and coupons wait for the owner's coupon rules (Q-05), so an agent can
 * send neither; unknown fields are refused.
 */
export const AiCartSchema = CartSchema.omit({
  manualDiscount: true,
  couponCodes: true,
  // ADR-0019: a customer's credit is put on an order by staff, with a manager's PIN.
  customerCredit: true,
})
  .extend({ lines: z.array(AiCartLineSchema).min(1).max(200) })
  .strict();

/**
 * What an agent may say about fulfillment: the type (pickup for now), a time and a note.
 * Delivery zones and table numbers are staff matters.
 */
export const AiFulfillmentSchema = FulfillmentSchema.pick({
  type: true,
  scheduledAt: true,
  note: true,
}).strict();

/** The prefix the hub puts before an agent's cancel reason (the event allows 200). */
export const AI_CANCEL_PREFIX = 'AI phone agent: ';

/** POST /v1/integrations/ai-orders/quote: price a cart; nothing is stored. */
export const AiOrderQuoteRequestSchema = z
  .object({ fulfillment: AiFulfillmentSchema, cart: AiCartSchema })
  .strict();

/**
 * POST /v1/integrations/ai-orders: create an AI phone order. Send the same
 * externalOrderId as the Idempotency-Key header; a retry answers the same order. The
 * agent never sends prices; unknown fields are refused.
 */
export const AiOrderCreateRequestSchema = z
  .object({
    externalOrderId: AiExternalOrderIdSchema,
    caller: AiOrderCallerSchema.default({}),
    fulfillment: AiFulfillmentSchema,
    cart: AiCartSchema,
  })
  .strict();

/** What the agent gets back: the hub's order, its price and that staff must send it. */
export const AiOrderResponseSchema = z
  .object({
    orderId: z.uuid(),
    externalOrderId: AiExternalOrderIdSchema,
    revision: z.number().int().min(1),
    /**
     * WAITING_FOR_STAFF until a person sends it (Q-41 default); SENT once staff sent it
     * to the kitchen; CANCELLED when staff or the agent cancelled it.
     */
    status: z.enum(['WAITING_FOR_STAFF', 'SENT', 'CANCELLED']),
    menuVersionId: z.string().min(1),
    quote: QuoteResultSchema,
  })
  .strict();

export type AiOrderQuoteRequest = z.infer<typeof AiOrderQuoteRequestSchema>;
export type AiOrderCreateRequest = z.infer<typeof AiOrderCreateRequestSchema>;
export type AiOrderResponse = z.infer<typeof AiOrderResponseSchema>;

/**
 * POST /v1/integrations/ai-orders/:orderId/revise: the whole new cart and fulfillment
 * at the revision the agent last saw. Lines keep their lineId (from the quote lines);
 * lines without one are new. Only while the order waits for staff.
 */
export const AiOrderReviseRequestSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    fulfillment: AiFulfillmentSchema,
    cart: AiCartSchema,
  })
  .strict();

/** POST /v1/integrations/ai-orders/:orderId/cancel: the caller changed their mind. */
export const AiOrderCancelRequestSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    // The stored reason carries AI_CANCEL_PREFIX and must fit the event's 200.
    reason: z
      .string()
      .trim()
      .min(1)
      .max(200 - AI_CANCEL_PREFIX.length),
  })
  .strict();

export type AiOrderReviseRequest = z.infer<typeof AiOrderReviseRequestSchema>;
export type AiOrderCancelRequest = z.infer<typeof AiOrderCancelRequestSchema>;
export type AiCart = z.infer<typeof AiCartSchema>;

/**
 * GET /v1/orders/:orderId/ai-request (staff, CUSTOMER_VIEW): who called, for the person
 * checking an AI order before sending it (M7-T05). Private: never on tickets.
 */
export const AiOrderRequestViewSchema = z
  .object({
    externalOrderId: AiExternalOrderIdSchema,
    callerName: z.string().nullable(),
    callerPhone: z.string().nullable(),
    /** M8-T06a: the address typed on the website for a delivery; staff attach it themselves. */
    deliveryAddress: z
      .object({
        line1: z.string(),
        line2: z.string(),
        city: z.string(),
        region: z.string(),
        postalCode: z.string(),
        instructions: z.string(),
      })
      .strict()
      .nullable()
      .optional(),
    /** M8-T06a: the total the website quoted the customer; absent when not a web order. */
    quotedTotalCents: z.number().int().nonnegative().optional(),
    /**
     * M7-T06: the customer on file for the caller's phone. ATTACHED: the hub attached it
     * (one match, the name fits); POSSIBLE: one match the hub did not attach (check the
     * name, then attach it); SEVERAL: more than one customer has this phone; NONE.
     */
    customerMatch: z
      .object({
        status: z.enum(['ATTACHED', 'POSSIBLE', 'SEVERAL', 'NONE']),
        names: z.array(z.string()).max(3),
      })
      .strict(),
  })
  .strict();
export type AiOrderRequestView = z.infer<typeof AiOrderRequestViewSchema>;

/** One thing the agent may offer the caller: an id to put in the cart and its spoken name. */
export const AiClarificationOptionSchema = z
  .object({ id: z.string().min(1), name: z.string().min(1) })
  .strict();

/**
 * A pricing problem in an AI cart, explained for the caller (M7-T04). `ask` is a question
 * in menu names (never ids); `options` are real choices that fit that line (at most six).
 * `fix` says what to do with the chosen option:
 * - replace: put its id at `path` (an item, size, option, portion or action).
 * - add: add it to the line or section at `path` as `{ modifierId: id }`.
 * - keep: keep at most `keep` of these options at `path` and drop the others.
 * - none: nothing to pick; read `ask` to the caller and change the order with them.
 */
export const AiClarificationSchema = z
  .object({
    code: PricingErrorCodeSchema,
    message: z.string(),
    path: z.string().optional(),
    lineId: z.string().optional(),
    ask: z.string().min(1),
    fix: z.enum(['replace', 'add', 'keep', 'none']),
    keep: z.number().int().min(1).optional(),
    options: z.array(AiClarificationOptionSchema).max(6),
  })
  .strict();
export type AiClarification = z.infer<typeof AiClarificationSchema>;
export type AiClarificationOption = z.infer<typeof AiClarificationOptionSchema>;

/**
 * GET /v1/integrations/ai-orders/status (M7-T08): whether the shop takes phone orders
 * now, for the agent to check at the start of a call. Any answer means the hub is up
 * (`now` is its clock); no answer is "store offline" (the cloud relay pauses ordering
 * on hub silence, M8-T02). `message` is what to read to the caller.
 */
export const AiStoreStatusSchema = z
  .object({
    /**
     * OPEN and CLOSED follow the published hours and the last-order times (CLOSED also means
     * "past last orders for tonight"); NOT_READY: no menu or no order database.
     */
    status: z.enum(['OPEN', 'CLOSED', 'NOT_READY']),
    acceptingOrders: z.boolean(),
    now: z.iso.datetime({ offset: true }),
    timeZone: z.string().min(1),
    /** While open: when today's hours end (HH:MM, possibly after midnight). */
    closesAt: TimeOfDaySchema.optional(),
    /** While closed: the next opening, `inDays` from today (0 = later today). */
    opensAt: z
      .object({ day: DayOfWeekSchema, time: TimeOfDaySchema, inDays: z.number().int().min(0) })
      .strict()
      .optional(),
    message: z.string().min(1),
    /** NOT_READY: ask again after this long. */
    retryAfterSeconds: z.number().int().min(1).optional(),
  })
  .strict();
export type AiStoreStatus = z.infer<typeof AiStoreStatusSchema>;
