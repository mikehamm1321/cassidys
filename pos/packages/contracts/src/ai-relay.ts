import { z } from 'zod';
import {
  AiCartSchema,
  AiExternalOrderIdSchema,
  AiFulfillmentSchema,
  AiOrderCallerSchema,
  AiOrderResponseSchema,
} from './ai';

/**
 * M7-T13 (ADR-0018): AI phone orders reach the hub through the hosted ordering service.
 *
 * Towards the agent the ordering service answers the SAME routes and schemas as the hub
 * (`./ai.ts`): menu schema, status, quote, create. This file is the other half: what the hub
 * and the ordering service say to each other. The hub always calls out (ADR-0015).
 *
 *   agent  --create-->  ordering service  <--waits--  hub   (the hub holds a request open)
 *                                          --order-->
 *                                          <--claim--
 *                                          <--result-- (placed as a draft, or refused)
 *   agent  <--answer--  ordering service
 *
 * The agent is told the order is with the shop only after the hub's `PLACED` result. A caller
 * is on the phone, so the whole exchange is bounded (`AI_RELAY_CREATE_WAIT_MS`).
 */

/** How long the ordering service keeps the agent's create waiting for the hub's result. */
export const AI_RELAY_CREATE_WAIT_MS = 8_000;
/** The longest the hub may ask the ordering service to hold its "any phone orders?" request. */
export const AI_RELAY_HOLD_MAX_SECONDS = 25;
/**
 * An AI order nobody at the hub claimed when the agent's wait ran out is withdrawn: it can
 * never be claimed afterwards, so the caller is truthfully told nothing was placed.
 */
export const AI_RELAY_STATUSES = ['RECEIVED', 'CLAIMED', 'PLACED', 'REFUSED', 'WITHDRAWN'] as const;
export const AiRelayStatusSchema = z.enum(AI_RELAY_STATUSES);
export type AiRelayStatus = z.infer<typeof AiRelayStatusSchema>;

/**
 * GET /v1/hub/ai-orders?hold=<seconds> (the hub's key). Answers at once when a phone order
 * waits, otherwise holds the request up to `hold` seconds (0 = answer at once) and answers an
 * empty list. Only `RECEIVED` orders are listed, oldest first.
 */
export const AiRelayPullQuerySchema = z
  .object({
    hold: z.coerce.number().int().min(0).max(AI_RELAY_HOLD_MAX_SECONDS).default(0),
  })
  .strict();

/** One phone order as the hub pulls it: what the agent sent, and what it was quoted. */
export const AiOrderForHubSchema = z
  .object({
    /** The order's id on both sides: the hub creates its order with this id, so it exists once. */
    id: z.uuid(),
    externalOrderId: AiExternalOrderIdSchema,
    receivedAt: z.iso.datetime(),
    caller: AiOrderCallerSchema,
    fulfillment: AiFulfillmentSchema,
    cart: AiCartSchema,
    /** The menu version the ordering service priced it with, and its total. */
    menuVersionId: z.uuid(),
    quotedTotalCents: z.number().int().min(0),
  })
  .strict();
export type AiOrderForHub = z.infer<typeof AiOrderForHubSchema>;

export const AiRelayPullSchema = z
  .object({ orders: z.array(AiOrderForHubSchema).max(20) })
  .strict();
export type AiRelayPull = z.infer<typeof AiRelayPullSchema>;

/**
 * POST /v1/hub/ai-orders/:id/claim (the hub's key): "I am creating this one". Answers
 * `{ claimed: true }`, or 409 `AI_ORDER_WITHDRAWN` when the agent's wait ran out first (the
 * hub must then create nothing). Claiming twice is fine (a lost reply).
 */
export const AiRelayClaimSchema = z.object({ claimed: z.literal(true) }).strict();

/** Why the hub did not place a phone order. `message` is for the agent, in plain words. */
export const AiRelayRefusalCodeSchema = z.enum([
  /** The hub's own price differs from the one the caller was read. */
  'PRICE_CHANGED',
  /** The hub cannot price the cart as it stands (its menu moved on): `details` explains. */
  'ORDER_NOT_PRICEABLE',
  'ITEM_UNAVAILABLE',
  'STORE_CLOSED',
  /** Over the size the agent may take (Q-46). */
  'AI_ORDER_TOO_LARGE',
  /** Not a pickup, or anything else the hub's AI route would refuse. */
  'AI_FULFILLMENT_NOT_SUPPORTED',
  'AI_NOTE_TOO_LONG',
  /** The business day is closed, the database is away, or any other reason it could not be made. */
  'HUB_CANNOT_TAKE_IT',
]);
export type AiRelayRefusalCode = z.infer<typeof AiRelayRefusalCodeSchema>;

/**
 * POST /v1/hub/ai-orders/:id/result (the hub's key), once, after a claim. The same result
 * again is accepted (a lost reply); a different one never replaces it.
 * - PLACED: the hub made the order as an AI_PHONE draft that waits for a person (Q-41). `order`
 *   is exactly what the hub's own AI route would have answered, with the hub's quote.
 * - REFUSED: nothing was made (or it was taken back before this was sent).
 */
export const AiRelayResultSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('PLACED'), order: AiOrderResponseSchema }).strict(),
  z
    .object({
      outcome: z.literal('REFUSED'),
      code: AiRelayRefusalCodeSchema,
      message: z.string().min(1).max(300),
      /** For ORDER_NOT_PRICEABLE: `{ errors, clarifications }` as the hub's route gives them. */
      details: z.unknown().optional(),
    })
    .strict(),
]);
export type AiRelayResult = z.infer<typeof AiRelayResultSchema>;

/**
 * What the agent gets from the ordering service where the hub's route would have answered
 * differently, because the hub is not in the room:
 * - 409 `AI_ORDER_NOT_PLACED`: the hub did not take the order in time and it was withdrawn.
 *   Nothing was placed; that is certain. (Not a 5xx: the agent must not treat it as unknown.)
 * - 504 `AI_ORDER_UNCONFIRMED`: the hub claimed the order and has not answered yet. It may be
 *   on the POS. The agent says it could not be confirmed and hands the caller to a person; a
 *   retry with the same `externalOrderId` answers the result once it is known.
 * - 503 `AI_STORE_OFFLINE` (quote and create): the hub has been silent, or the shop paused
 *   phone orders; nothing is stored.
 * A `REFUSED` result is answered with the status the hub's route uses for that code (422, or
 * 400 for AI_NOTE_TOO_LONG) and the same error body. `ITEM_UNAVAILABLE` and `STORE_CLOSED` are the
 * hub telling the service why; the agent gets what the hub's route says for them, 422
 * `ORDER_NOT_PRICEABLE` with the reasons in `details`.
 */
export const AI_RELAY_AGENT_ERRORS = [
  'AI_ORDER_NOT_PLACED',
  'AI_ORDER_UNCONFIRMED',
  'AI_STORE_OFFLINE',
] as const;
