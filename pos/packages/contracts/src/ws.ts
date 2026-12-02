import { z } from 'zod';

/**
 * WebSocket protocol between hub and clients (BLUEPRINT §11.3).
 *
 * Topics: `orders.{locationId}`, `kitchen.{stationId}`, `dispatch.{locationId}`,
 * `printers.{locationId}`, `system.{locationId}`, `calls.{locationId}`,
 * `money.{locationId}`, `menu.{locationId}`.
 *
 * Every event on a topic carries a per-topic `seq` (1, 2, 3, …) and the hub's
 * `epoch` (a new ID each time the hub process starts). A client that sees a
 * gap in `seq`, or a different `epoch`, must resync that topic over REST.
 * On (re)subscribe a client may send `since` = the last (epoch, seq) it saw;
 * the hub replays what it still has buffered, or tells the client to resync.
 */

export const TOPIC_PREFIXES = [
  'orders',
  'kitchen',
  'dispatch',
  'printers',
  'system',
  'calls',
  'money',
  'menu',
] as const;
export type TopicPrefix = (typeof TOPIC_PREFIXES)[number];

export const TopicSchema = z
  .string()
  .regex(
    /^(orders|kitchen|dispatch|printers|system|calls|money|menu)\.[A-Za-z0-9_-]{1,64}$/,
    'topic must look like orders.<locationId>',
  );
export type Topic = z.infer<typeof TopicSchema>;

export function topic(prefix: TopicPrefix, id: string): Topic {
  return TopicSchema.parse(`${prefix}.${id}`);
}

/**
 * M8-T08c: `menu.{locationId}` says a new menu version was published (an editor Publish or
 * a one-tap sold out / back in stock). It carries the version only: terminals fetch the
 * menu itself over REST, so nothing a terminal may not see travels on the socket.
 */
export const MENU_CHANGED_EVENT = 'menu.changed';
export const MenuChangedPayloadSchema = z
  .object({
    menuVersionId: z.string().min(1),
    version: z.number().int().positive(),
  })
  .strict();
export type MenuChangedPayload = z.infer<typeof MenuChangedPayloadSchema>;

export const SincePositionSchema = z.object({
  epoch: z.string().min(1),
  seq: z.number().int().nonnegative(),
});
export type SincePosition = z.infer<typeof SincePositionSchema>;

// ---- client → server -------------------------------------------------------

export const WsSubscribeSchema = z.object({
  type: z.literal('subscribe'),
  topics: z.array(TopicSchema).min(1).max(32),
  since: z.record(TopicSchema, SincePositionSchema).optional(),
});

export const WsClientMessageSchema = z.discriminatedUnion('type', [
  WsSubscribeSchema,
  z.object({ type: z.literal('unsubscribe'), topics: z.array(TopicSchema).min(1).max(32) }),
  z.object({ type: z.literal('ping'), t: z.number().optional() }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

// ---- server → client -------------------------------------------------------

export const WsEventSchema = z.object({
  type: z.literal('event'),
  topic: TopicSchema,
  epoch: z.string().min(1),
  seq: z.number().int().positive(),
  eventType: z.string().min(1),
  payload: z.unknown(),
  /** Hub time the event was published, ISO-8601 UTC. */
  ts: z.string(),
});
export type WsEvent = z.infer<typeof WsEventSchema>;

export const RESYNC_REASONS = ['epoch_changed', 'buffer_overflow', 'unknown_since', 'gap'] as const;
export type ResyncReason = (typeof RESYNC_REASONS)[number];

export const WsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), epoch: z.string().min(1), serverTime: z.string() }),
  z.object({
    type: z.literal('subscribed'),
    topic: TopicSchema,
    epoch: z.string().min(1),
    /** Latest seq on the topic at subscription time (0 if nothing published yet). */
    seq: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal('unsubscribed'), topic: TopicSchema }),
  WsEventSchema,
  z.object({
    type: z.literal('resync'),
    topic: TopicSchema,
    epoch: z.string().min(1),
    seq: z.number().int().nonnegative(),
    reason: z.enum(RESYNC_REASONS),
  }),
  z.object({ type: z.literal('pong'), t: z.number().optional() }),
  z.object({ type: z.literal('error'), code: z.string().min(1), message: z.string() }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;
