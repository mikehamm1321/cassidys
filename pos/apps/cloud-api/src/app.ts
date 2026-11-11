import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, type ZodType } from 'zod';
import {
  CartSchema,
  MenuDocumentSchema,
  MenuIdSchema,
  PricingContextSchema,
  type QuoteResult,
} from '@cassidys/contracts';
import type { Clock } from '@cassidys/domain';
import { price } from '@cassidys/pricing';
import type { OrderingStore, StoredMenu } from './store';

/**
 * The hosted ordering service (ADR-0015, M8-T01/T03). It is the only part of the system on
 * the internet. The hub calls it (menu, heartbeat, and later the order pull); it never calls
 * the hub. Customers read the menu and get totals from `@cassidys/pricing`, the same engine
 * the hub runs, so an online total is the counter total.
 */
export interface OrderingAppOptions {
  store: OrderingStore;
  clock: Clock;
  /** The secret the hub presents (Bearer). At least 32 characters; never logged. */
  hubKey: string;
  /** With no heartbeat for this long the shop is treated as unreachable. Default 60 s. */
  hubSilentAfterMs?: number;
  logger?: boolean;
}

export type StoreReason = 'OK' | 'NO_MENU' | 'HUB_SILENT' | 'PAUSED';

class OrderingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

const MenuPushSchema = z
  .object({
    versionId: z.uuid(),
    version: z.number().int().min(1),
    publishedAt: z.iso.datetime(),
    storeName: z.string().trim().min(1).max(80),
    phone: z.string().trim().min(1).max(32).nullable().default(null),
    timeZone: z.string().min(1).max(64),
    document: MenuDocumentSchema,
  })
  .strict();

const HeartbeatSchema = z.object({ accepting: z.boolean() }).strict();

/** What a customer may say about a quote: the cart and how they want it. Nothing else. */
const StorefrontQuoteSchema = z
  .object({
    cart: CartSchema,
    fulfillmentType: PricingContextSchema.shape.fulfillmentType,
    deliveryZoneId: MenuIdSchema.optional(),
  })
  .strict();

const PAUSED_MESSAGE: Record<Exclude<StoreReason, 'OK'>, string> = {
  NO_MENU: 'Online ordering is not set up yet. Please call the shop.',
  HUB_SILENT:
    'We cannot reach the shop right now, so we are not taking online orders. Please call.',
  PAUSED: 'The shop is not taking online orders right now. Please call.',
};

export function buildOrderingApp(options: OrderingAppOptions): FastifyInstance {
  if (options.hubKey.length < 32) throw new Error('The hub key must be at least 32 characters');
  const { store, clock } = options;
  const silentAfter = options.hubSilentAfterMs ?? 60_000;
  const keyHash = createHash('sha256').update(options.hubKey).digest();
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 2 * 1024 * 1024 });

  app.setErrorHandler((error, request, reply) => {
    const known = error instanceof OrderingError;
    const status = known ? error.status : ((error as { statusCode?: number }).statusCode ?? 500);
    if (!known && status >= 500) request.log.error({ err: error }, 'ordering service error');
    void reply.status(status).send({
      error: {
        code: known ? error.code : status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL',
        message: known
          ? error.message
          : status === 400
            ? 'The request is not valid'
            : status < 500
              ? 'Not found'
              : 'Something went wrong. Please try again.',
        retryable: known ? error.retryable : status >= 500,
        requestId: request.id,
      },
    });
  });

  const parse = <T>(schema: ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success)
      throw new OrderingError(400, 'VALIDATION_FAILED', 'The request is not valid');
    return result.data;
  };

  /** Constant-time check of the hub's key; the header must be exactly "Bearer <key>". */
  const requireHub = (request: FastifyRequest): void => {
    const header = request.headers.authorization ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    const hash = createHash('sha256').update(presented).digest();
    if (presented === '' || !timingSafeEqual(hash, keyHash))
      throw new OrderingError(401, 'UNAUTHENTICATED', 'Not allowed');
  };

  const state = async (): Promise<{ menu: StoredMenu | undefined; reason: StoreReason }> => {
    const menu = await store.menu();
    if (menu === undefined) return { menu, reason: 'NO_MENU' };
    const beat = await store.heartbeat();
    if (beat === undefined || clock.nowMs() - beat.at.getTime() > silentAfter)
      return { menu, reason: 'HUB_SILENT' };
    return { menu, reason: beat.accepting ? 'OK' : 'PAUSED' };
  };

  // ---- The hub's side --------------------------------------------------------------

  app.put('/v1/hub/menu', async (request) => {
    requireHub(request);
    const body = parse(MenuPushSchema, request.body);
    if (!(await store.saveMenu(body)))
      throw new OrderingError(409, 'MENU_OLDER', 'A newer menu is already published here');
    return { versionId: body.versionId, version: body.version };
  });

  app.post('/v1/hub/heartbeat', async (request) => {
    requireHub(request);
    const body = parse(HeartbeatSchema, request.body);
    await store.saveHeartbeat({ at: clock.now(), accepting: body.accepting });
    return { receivedAt: clock.nowIso() };
  });

  // ---- The customer's side ---------------------------------------------------------

  app.get('/v1/store', async () => {
    const { menu, reason } = await state();
    return {
      name: menu?.storeName ?? null,
      phone: menu?.phone ?? null,
      accepting: reason === 'OK',
      reason,
    };
  });

  app.get('/v1/menu', async () => {
    const { menu } = await state();
    if (menu === undefined)
      throw new OrderingError(503, 'MENU_NOT_PUBLISHED', PAUSED_MESSAGE.NO_MENU, true);
    return {
      versionId: menu.versionId,
      publishedAt: menu.publishedAt,
      timeZone: menu.timeZone,
      document: menu.document,
    };
  });

  app.post('/v1/quote', async (request): Promise<QuoteResult & { menuVersionId?: string }> => {
    const body = parse(StorefrontQuoteSchema, request.body);
    const { menu, reason } = await state();
    if (menu === undefined || reason !== 'OK')
      throw new OrderingError(
        503,
        reason === 'NO_MENU' ? 'MENU_NOT_PUBLISHED' : 'ORDERING_PAUSED',
        PAUSED_MESSAGE[reason === 'OK' ? 'NO_MENU' : reason],
        true,
      );
    // The channel, the time and the shop are ours to say, never the customer's.
    const context = PricingContextSchema.parse({
      locationId: menu.document.locationId,
      at: clock.nowIso(),
      channel: 'WEB',
      fulfillmentType: body.fulfillmentType,
      timeZone: menu.timeZone,
      ...(body.deliveryZoneId === undefined ? {} : { deliveryZoneId: body.deliveryZoneId }),
    });
    const result = price(body.cart, menu.document, context);
    return result.ok ? { ...result, menuVersionId: menu.versionId } : result;
  });

  return app;
}
