import { z } from 'zod';

/**
 * M8-T07 text messages to a customer about their own order (BLUEPRINT: "Order status page +
 * SMS/email confirmations (opt-in rules)"). Built to a boundary: no provider is chosen yet, so
 * the hub keeps a durable queue and a sender a real provider plugs into later.
 *
 * Never marketing: a message goes only to the number given for one order, only when the
 * customer said yes for that order, and says nothing but the order's number, the amount and
 * the shop. Never a name, an address or what was ordered.
 */

/** The key in `locations.settings` that switches messages on. Missing or unreadable: off. */
export const CUSTOMER_MESSAGES_SETTINGS_KEY = 'customerMessages';

export const CustomerMessageSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type CustomerMessageSettings = z.infer<typeof CustomerMessageSettingsSchema>;
export const DEFAULT_CUSTOMER_MESSAGE_SETTINGS: CustomerMessageSettings = { enabled: false };

/** A message not sent within this long of being queued is dropped: a late "it's in" is worse. */
export const CUSTOMER_MESSAGE_EXPIRY_MS = 15 * 60_000;
/**
 * At most this many texts to one number per location in any `CUSTOMER_MESSAGE_PHONE_WINDOW_MS`
 * (a sliding window): anyone can type any number on the website, so the shop's texts can
 * never become a way to pester someone.
 */
export const CUSTOMER_MESSAGE_PHONE_DAILY_LIMIT = 3;
export const CUSTOMER_MESSAGE_PHONE_WINDOW_MS = 24 * 60 * 60_000;
/** One SMS segment of plain GSM characters. */
export const CUSTOMER_MESSAGE_MAX_LENGTH = 160;
/** The retention sweep deletes queue rows (they hold a phone number) after this many days. */
export const CUSTOMER_MESSAGE_RETENTION_DAYS = 30;

/** A US number in E.164 (+1, then a 10-digit North American number). */
export const US_E164_PATTERN = /^\+1[2-9]\d{2}[2-9]\d{6}$/;

export const CustomerMessageKindSchema = z.enum([
  'ACCEPTED_PICKUP',
  'ACCEPTED_DELIVERY',
  'ACCEPTED_LATER',
  'NOT_TAKEN',
]);
export type CustomerMessageKind = z.infer<typeof CustomerMessageKindSchema>;

/**
 * QUEUED: waiting for its next try. SENDING: a sender has it now (or crashed holding it).
 * SENT: the provider took it. FAILED: the provider refused it for good (or the customer was
 * erased first). EXPIRED: not sent within 15 minutes of being queued.
 */
export const CustomerMessageStatusSchema = z.enum([
  'QUEUED',
  'SENDING',
  'SENT',
  'FAILED',
  'EXPIRED',
]);
export type CustomerMessageStatus = z.infer<typeof CustomerMessageStatusSchema>;

/** Printable ASCII only: one non-GSM character makes a provider split or reprice the text. */
const PLAIN_TEXT = /^[\x20-\x7e]+$/;

/** Who the message says it is from. Parameters, so the templates hold no shop details. */
export const CustomerMessageShopSchema = z
  .object({
    name: z.string().trim().min(1).max(40).regex(PLAIN_TEXT),
    /** The number the customer should call; null when the shop has none set. */
    phone: z
      .string()
      .regex(/^[0-9+() .-]{7,20}$/)
      .nullable(),
  })
  .strict();
export type CustomerMessageShop = z.infer<typeof CustomerMessageShopSchema>;

const accepted = {
  /** The order's number on the day; null shows as "your order". */
  displayNumber: z.number().int().min(1).max(99_999).nullable(),
  totalCents: z.number().int().min(0).max(99_999_999),
  /** Paid already online: the message says paid instead of what to pay. */
  paid: z.boolean(),
};

/** What one message says, by kind. Nothing about the customer is a parameter. */
export const CustomerMessageContentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ACCEPTED_PICKUP'), ...accepted }).strict(),
  z.object({ kind: z.literal('ACCEPTED_DELIVERY'), ...accepted }).strict(),
  z
    .object({
      kind: z.literal('ACCEPTED_LATER'),
      ...accepted,
      fulfillment: z.enum(['PICKUP', 'DELIVERY']),
      /** When it will be ready or arrive. */
      readyAt: z.iso.datetime({ offset: true }),
      /** The shop's IANA time zone, for the time shown. */
      timeZone: z.string().min(1).max(64),
    })
    .strict(),
  z.object({ kind: z.literal('NOT_TAKEN') }).strict(),
]);
export type CustomerMessageContent = z.infer<typeof CustomerMessageContentSchema>;

/** What the online intake passes to queue one message (`CustomerMessages.enqueue`). */
export const EnqueueCustomerMessageSchema = z
  .object({
    locationId: z.uuid(),
    /** The order (for a web order, the id it was placed under, which the hub order shares). */
    orderId: z.uuid(),
    /** The customer said yes to a text about this order. False: nothing is queued. */
    optIn: z.boolean(),
    /** As the customer gave it; anything but a US number in E.164 is not queued. */
    phone: z.string().max(32),
    shop: CustomerMessageShopSchema,
    content: CustomerMessageContentSchema,
  })
  .strict();
export type EnqueueCustomerMessage = z.infer<typeof EnqueueCustomerMessageSchema>;

/** Why nothing was queued. */
export const CustomerMessageSkipReasonSchema = z.enum([
  'NO_OPT_IN',
  'SWITCHED_OFF',
  'NO_PROVIDER',
  'PHONE_NOT_US_E164',
  /** This number already had `CUSTOMER_MESSAGE_PHONE_DAILY_LIMIT` texts in the last 24 hours. */
  'PHONE_DAILY_LIMIT',
]);
export type CustomerMessageSkipReason = z.infer<typeof CustomerMessageSkipReasonSchema>;

export const EnqueueCustomerMessageResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('QUEUED'), id: z.uuid() }).strict(),
  /** This order already has this kind of message (a repeat call, or two at once). */
  z.object({ outcome: z.literal('ALREADY_QUEUED'), id: z.uuid() }).strict(),
  z.object({ outcome: z.literal('SKIPPED'), reason: CustomerMessageSkipReasonSchema }).strict(),
]);
export type EnqueueCustomerMessageResult = z.infer<typeof EnqueueCustomerMessageResultSchema>;

/** A provider's error as stored: a short code, never its text (which can hold the number). */
export const CUSTOMER_MESSAGE_ERROR_CODE = /^[A-Z0-9_]{1,40}$/;

/** One queued message in a customer's data export (matched by their phone numbers). */
export const CustomerMessageExportEntrySchema = z
  .object({
    orderId: z.uuid(),
    kind: CustomerMessageKindSchema,
    phone: z.string().nullable(),
    body: z.string().nullable(),
    status: CustomerMessageStatusSchema,
    queuedAt: z.iso.datetime(),
    sentAt: z.iso.datetime().nullable(),
  })
  .strict();
export type CustomerMessageExportEntry = z.infer<typeof CustomerMessageExportEntrySchema>;
