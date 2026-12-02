import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, type ZodType } from 'zod';
import {
  AI_RELAY_CREATE_WAIT_MS,
  asCart,
  MenuDocumentSchema,
  MenuIdSchema,
  OnlineOrderRequestSchema,
  OnlineOrderResultSchema,
  PricingContextSchema,
  StorefrontCartSchema,
  type MenuDocument,
  type OnlineOrderForHub,
  type OnlineOrderPlaced,
  type OnlineOrderRequest,
  type OnlineOrderResult,
  type OnlineOrderStatusView,
  type QuoteResult,
  type StorefrontCart,
} from '@cassidys/contracts';
import { systemIdGen, type Clock, type IdGen } from '@cassidys/domain';
import { price, isStoreOpen, localParts, pastLastOrder, lastOrderMessage } from '@cassidys/pricing';
import { orderingLoggerOptions, type OrderingLogOptions } from './logging';
import { PhoneLimitReached, type OrderingStore, type StoredMenu, type StoredOrder } from './store';
import {
  AI_ORPHAN_MARGIN_MS,
  DEFAULT_AI_RELAY_SETTINGS,
  installAiRelay,
  type AiRelaySettings,
} from './ai/routes';
import { memoryAiRelayStore, type AiRelayStore } from './ai/store';

/**
 * The hosted ordering service (ADR-0015, M8). It is the only part of the system on the
 * internet. The hub calls it (menu, heartbeat, the order hand-off); it never calls the hub.
 * Customers read the menu, get totals from `@cassidys/pricing` (the engine the hub runs)
 * and place guest orders that are paid at pickup or to the driver. No card data.
 *
 * It must sit behind TLS, and behind a proxy that does not log `Authorization` or
 * `x-order-token`: the hub key is all it takes to act as the shop.
 */
export interface OrderingAppOptions {
  store: OrderingStore;
  clock: Clock;
  /** The secret the hub presents (Bearer). At least 32 characters; never logged. */
  hubKey: string;
  /**
   * Secret behind the customers' status links. Default: derived from the hub key, which
   * means changing the hub key ends every open status link; set it to keep them.
   */
  statusSecret?: string;
  ids?: IdGen;
  /** With no heartbeat for this long the shop is treated as unreachable. Default 60 s. */
  hubSilentAfterMs?: number;
  /** An order the hub has not taken after this long is dead. Default 5 minutes. */
  takeWithinMs?: number;
  /** An order for later must be at least this far ahead. Default 20 minutes. */
  scheduleLeadMs?: number;
  /** ... and at most this far ahead. Default 48 hours (today or tomorrow). */
  scheduleAheadMs?: number;
  /**
   * New orders one address may place in a minute (default 6), and quotes (default 60). An
   * IPv6 address counts as its /64.
   */
  ordersPerMinute?: number;
  quotesPerMinute?: number;
  /**
   * The same limits for a whole IPv6 /48 (default 12 orders and 120 quotes a minute), so a
   * visitor holding many /64s of one network cannot multiply the limit above. Higher than
   * the /64 limits: a phone network may put many customers in one /48. IPv4 is unaffected.
   */
  ordersPerMinutePer48?: number;
  quotesPerMinutePer48?: number;
  /** The most orders that may wait for the shop at once; beyond it customers are asked to call. */
  maxWaiting?: number;
  /** Orders one phone number may have waiting for the shop's answer at once. Default 1. */
  maxWaitingPerPhone?: number;
  /** Closed orders (answered, expired) are forgotten after this long. Default 24 hours. */
  keepClosedMs?: number;
  /**
   * An order the hub claimed and has not answered after this long is closed (shown to the
   * customer as not confirmed), so it is forgotten like any closed order. The hub answers
   * every order it holds within 20 minutes while it runs; this is for a hub that crashed,
   * was restored or was switched off. Default 12 hours.
   */
  claimedStaleMs?: number;
  /**
   * How to find the customer's address behind a proxy (Fastify `trustProxy`). Off by
   * default. The number of proxies in front (1 behind a host's proxy), or the proxy's own
   * address or network ("10.0.0.0/8"). Never `true`: it believes the first forwarded
   * address, which the customer writes, so anyone could step around the limits.
   */
  trustProxy?: boolean | number | string;
  /**
   * The built storefront, by URL path ("/index.html", "/assets/app.js"): served to browsers
   * for anything that is not the API. Read once at start by the caller; never a file name
   * from a request.
   */
  site?: ReadonlyMap<string, SiteFile>;
  /**
   * Off by default. On: log lines without customer data or secrets (`logging.ts`); an
   * object chooses the level and, for tests, the stream.
   */
  logger?: boolean | OrderingLogOptions;
  /**
   * M7-T13 (ADR-0018): the AI phone agent's secret (`X-Api-Key`), at least 32 characters and
   * never the hub key; never logged. Unset: the agent's routes do not exist (404).
   */
  agentKey?: string;
  /** Where AI phone orders are kept on their way to the hub. Default: in memory. */
  aiStore?: AiRelayStore;
  /** The agent's limits and waits; defaults as on the hub (20 creates, 120 quotes a minute). */
  aiSettings?: Partial<Omit<AiRelaySettings, 'agentKey'>>;
}

/** What the sweep closes and forgets, and when (the same rules the routes apply). */
export interface SweepOptions {
  takeWithinMs?: number;
  claimedStaleMs?: number;
  keepClosedMs?: number;
  /** M7-T13: AI phone orders are closed and forgotten by the same rules, when given. */
  aiStore?: AiRelayStore;
  /** How long an AI create waits for the hub (default AI_RELAY_CREATE_WAIT_MS). */
  aiCreateWaitMs?: number;
}

export const DEFAULT_TAKE_WITHIN_MS = 5 * 60_000;
export const DEFAULT_CLAIMED_STALE_MS = 12 * 60 * 60_000;
export const DEFAULT_KEEP_CLOSED_MS = 24 * 60 * 60_000;

/**
 * Closes what can no longer be answered, then forgets every order closed longer ago than
 * the keeping time: the customer's name, phone, email, address, note and cart go with the
 * row. Run by every hub heartbeat, and by the service's own timer (`apps/cloud-api`), so
 * a hub that never comes back cannot keep customer data in the service.
 */
export async function sweepOrders(
  store: OrderingStore,
  clock: Clock,
  options: SweepOptions = {},
): Promise<{ closed: number; forgotten: number }> {
  const now = clock.nowMs();
  const closed = await store.closeOverdue(
    new Date(now - (options.takeWithinMs ?? DEFAULT_TAKE_WITHIN_MS)),
    new Date(now - (options.claimedStaleMs ?? DEFAULT_CLAIMED_STALE_MS)),
    new Date(now),
  );
  const forgotten = await store.purgeClosedBefore(
    new Date(now - (options.keepClosedMs ?? DEFAULT_KEEP_CLOSED_MS)),
  );
  if (options.aiStore === undefined) return { closed, forgotten };
  // A phone order left RECEIVED past its wait is withdrawn; one claimed and never answered is
  // closed (it stays CLAIMED); then, like web orders, gone with the caller's name and phone.
  const aiClosed = await options.aiStore.closeOverdueAiOrders(
    new Date(now - (options.aiCreateWaitMs ?? AI_RELAY_CREATE_WAIT_MS) - AI_ORPHAN_MARGIN_MS),
    new Date(now - (options.claimedStaleMs ?? DEFAULT_CLAIMED_STALE_MS)),
    new Date(now),
  );
  const aiForgotten = await options.aiStore.purgeAiOrdersClosedBefore(
    new Date(now - (options.keepClosedMs ?? DEFAULT_KEEP_CLOSED_MS)),
  );
  return { closed: closed + aiClosed, forgotten: forgotten + aiForgotten };
}

export type StoreReason = 'OK' | 'NO_MENU' | 'HUB_SILENT' | 'PAUSED';

export interface SiteFile {
  body: Buffer;
  /** Content type, e.g. "text/html; charset=utf-8". */
  type: string;
}

/** The page may load only its own files and talk only to its own service. */
const PAGE_POLICY =
  "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

class OrderingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly details?: unknown,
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

const HeartbeatSchema = z
  .object({
    accepting: z.boolean(),
    delivery: z.boolean().default(false),
    /** M8-T07b: absent from a hub that predates order texts, which cannot send them. */
    texts: z.boolean().default(false),
    /**
     * M7-T13: the hub takes AI phone orders through this service right now. Said only by a hub
     * with that switched on; it is separate from `accepting`, so a shop whose website is not
     * open (ONLINE_ORDERING=paused) can still take phone orders. Absent: as `accepting`.
     */
    phoneOrders: z.boolean().optional(),
  })
  .strict();

/** What a customer may say about a quote: the cart and how they want it. Nothing else. */
const StorefrontQuoteSchema = z
  .object({
    cart: StorefrontCartSchema,
    fulfillmentType: z.enum(['PICKUP', 'DELIVERY']),
    deliveryZoneId: MenuIdSchema.optional(),
    /** A6-04: the time chosen for an order for later; absent: as soon as possible. */
    scheduledAt: z.iso.datetime().optional(),
  })
  .strict();

const IdParams = z.object({ id: z.uuid() });

const PAUSED_MESSAGE: Record<Exclude<StoreReason, 'OK'>, string> = {
  NO_MENU: 'Online ordering is not set up yet. Please call the shop.',
  HUB_SILENT:
    'We cannot reach the shop right now, so we are not taking online orders. Please call.',
  PAUSED: 'The shop is not taking online orders right now. Please call.',
};

/** What the status page says of an order the shop took and never answered. */
export const UNCONFIRMED_MESSAGE =
  'The shop has not confirmed this order, so we cannot say whether it is being made. Please call the shop to check.';

const STATUS_CODES: Record<number, [string, string]> = {
  400: ['VALIDATION_FAILED', 'The request is not valid'],
  404: ['NOT_FOUND', 'Not found'],
  413: ['BODY_TOO_LARGE', 'The request is too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'Send JSON'],
};

/**
 * What customers may read of the menu: everything needed to show and build an order, and
 * nothing staff-only. Coupon codes stay with the shop (a customer types the one they have;
 * the engine checks it), and so do the shop's internal policies and notes.
 */
export type StorefrontMenu = Omit<MenuDocument, 'coupons' | 'policies' | 'notes'>;
export function storefrontMenu(document: MenuDocument): StorefrontMenu {
  const { coupons: _codes, policies: _policies, notes: _notes, ...shown } = document;
  return shown;
}

/**
 * An IPv4 address as a dual-stack listener reports it ("::ffff:203.0.113.7") is that IPv4
 * address, not the network ::ffff/64 shared by every IPv4 visitor.
 */
const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const ipv4Of = (ip: string): string => MAPPED_V4.exec(ip)?.[1] ?? ip;

/** One address for limits: an IPv6 customer is their /64, whatever they put after it. */
export function addressKey(ip: string): string {
  return ipv6Prefix(ip, 4) ?? ipv4Of(ip);
}

/**
 * The network an IPv6 address belongs to, as its first `groups` groups of 16 bits (4: the
 * /64, 3: the /48), written out in full and in lower case so every spelling of one address
 * gives one key. Undefined for an IPv4 address.
 */
export function ipv6Prefix(ip: string, groups: number): string | undefined {
  if (!ip.includes(':') || MAPPED_V4.test(ip)) return undefined;
  const head = (ip.split('%')[0] ?? ip).toLowerCase();
  const [left = '', right = ''] = head.split('::');
  const first = left === '' ? [] : left.split(':');
  const last = right === '' ? [] : right.split(':');
  const all = head.includes('::')
    ? [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last]
    : first;
  return all
    .slice(0, groups)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}

/**
 * Fastify (5.12.8 here) trusts nothing for a plain hop count (it cannot tell a proxy from a
 * direct visitor), so a count becomes the rule itself: believe the last `hops` senders, the
 * connection first. Each proxy appends what it saw, so the customer's own entries stay
 * further left and are never read.
 */
export function trustProxyFor(
  setting: boolean | number | string | undefined,
): boolean | string | ((address: string, hop: number) => boolean) {
  if (typeof setting !== 'number') return setting ?? false;
  if (!Number.isInteger(setting) || setting < 0) throw new Error('trustProxy: a whole number');
  return (_address, hop) => hop < setting;
}

export function buildOrderingApp(options: OrderingAppOptions): FastifyInstance {
  if (options.hubKey.length < 32) throw new Error('The hub key must be at least 32 characters');
  if (options.agentKey !== undefined && options.agentKey.length < 32)
    throw new Error('The agent key must be at least 32 characters');
  if (options.agentKey !== undefined && options.agentKey === options.hubKey)
    throw new Error('The agent key must differ from the hub key');
  const aiStore = options.aiStore ?? memoryAiRelayStore();
  const aiSettings: AiRelaySettings = {
    ...DEFAULT_AI_RELAY_SETTINGS,
    ...options.aiSettings,
    agentKey: options.agentKey,
  };
  const { store, clock } = options;
  const ids = options.ids ?? systemIdGen;
  const silentAfter = options.hubSilentAfterMs ?? 60_000;
  const takeWithin = options.takeWithinMs ?? DEFAULT_TAKE_WITHIN_MS;
  const maxWaiting = options.maxWaiting ?? 40;
  const maxWaitingPerPhone = options.maxWaitingPerPhone ?? 1;
  const keepClosed = options.keepClosedMs ?? DEFAULT_KEEP_CLOSED_MS;
  const claimedStale = options.claimedStaleMs ?? DEFAULT_CLAIMED_STALE_MS;
  const keyHash = createHash('sha256').update(options.hubKey).digest();
  // Limits are kept under keyed hashes: neither a phone number nor an address is held as
  // itself in the service's memory, and a key cannot be guessed from outside.
  const limitKey = createHmac('sha256', options.hubKey).update('ordering-limits').digest();
  const keyed = (value: string) => createHmac('sha256', limitKey).update(value).digest('hex');
  const logger = options.logger ?? false;
  const app: FastifyInstance = Fastify({
    logger: logger === false ? false : orderingLoggerOptions(logger === true ? {} : logger),
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: trustProxyFor(options.trustProxy),
  });

  // JSON only: the storefront and the hub send nothing else, so plain text is refused
  // (415) rather than read and then judged.
  app.removeContentTypeParser('text/plain');

  app.setErrorHandler((error, request, reply) => {
    const known = error instanceof OrderingError;
    const status = known ? error.status : ((error as { statusCode?: number }).statusCode ?? 500);
    if (!known && status >= 500) request.log.error({ err: error }, 'ordering service error');
    const [code, message] = known
      ? [error.code, error.message]
      : (STATUS_CODES[status] ??
        (status < 500
          ? ['REQUEST_REFUSED', 'The request was refused']
          : ['INTERNAL', 'Something went wrong. Please try again.']));
    void reply.status(status).send({
      error: {
        code,
        message,
        retryable: known ? error.retryable : status >= 500,
        ...(known && error.details !== undefined ? { details: error.details } : {}),
        requestId: request.id,
      },
    });
  });
  // Answers never get their type guessed, and say nothing of where the visitor came from.
  // What the service says (an order's status is shown to whoever holds its token, in a
  // header) is never kept by a cache in between.
  app.addHook('onSend', (request, reply, payload, done) => {
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('referrer-policy', 'no-referrer');
    if (reply.getHeader('cache-control') === undefined) {
      const path = request.url.split('?')[0] ?? '';
      if (path === '/v1' || path.startsWith('/v1/')) void reply.header('cache-control', 'no-store');
    }
    done(null, payload);
  });
  // Anything that is not an API route: the storefront's own files for a browser (the page
  // itself for an address that is not a file), otherwise the same plain answer, with
  // nothing of the request echoed.
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0] ?? '/';
    const page = request.method === 'GET' || request.method === 'HEAD';
    if (options.site !== undefined && page && path !== '/v1' && !path.startsWith('/v1/')) {
      const file =
        options.site.get(path) ??
        // A missing file is missing, and so is anything under /assets/ (those answers are
        // kept by browsers for a year); any other address is the page.
        (/\.[a-z0-9]+$/i.test(path) || path.startsWith('/assets/')
          ? undefined
          : options.site.get('/index.html'));
      if (file !== undefined) {
        void reply
          .status(200)
          .header('content-type', file.type)
          .header(
            'cache-control',
            path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
          );
        if (file.type.startsWith('text/html'))
          void reply.header('content-security-policy', PAGE_POLICY);
        void reply.send(file.body);
        return;
      }
    }
    void reply.status(404).send({
      error: { code: 'NOT_FOUND', message: 'Not found', retryable: false, requestId: request.id },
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

  const state = async (): Promise<{
    menu: StoredMenu | undefined;
    reason: StoreReason;
    delivery: boolean;
    /** The hub can text a customer about their order (only ever true while it takes orders). */
    texts: boolean;
  }> => {
    const menu = await store.menu();
    if (menu === undefined) return { menu, reason: 'NO_MENU', delivery: false, texts: false };
    const beat = await store.heartbeat();
    if (beat === undefined || clock.nowMs() - beat.at.getTime() > silentAfter)
      return { menu, reason: 'HUB_SILENT', delivery: false, texts: false };
    return {
      menu,
      reason: beat.accepting ? 'OK' : 'PAUSED',
      delivery: beat.delivery,
      texts: beat.accepting && beat.texts,
    };
  };
  /** The menu, when the shop takes orders now; otherwise the refusal the customer reads. */
  const open = async (): Promise<{ menu: StoredMenu; delivery: boolean; texts: boolean }> => {
    const { menu, reason, delivery, texts } = await state();
    if (menu === undefined || reason !== 'OK')
      throw new OrderingError(
        503,
        reason === 'NO_MENU' ? 'MENU_NOT_PUBLISHED' : 'ORDERING_PAUSED',
        PAUSED_MESSAGE[reason === 'OK' ? 'NO_MENU' : reason],
        true,
      );
    return { menu, delivery, texts };
  };

  /** Requests per address in the last minute, per kind; swept as it grows. */
  const windows = new Map<string, number[]>();
  let sweptAt = 0;
  /**
   * One request against every network the address is counted in: its own address (IPv4) or
   * /64, and for IPv6 also its /48. Counted only when every one has room, so a refused
   * request uses up nothing.
   */
  const allow = (
    kind: 'order' | 'quote',
    ip: string,
    limit: number,
    limitPer48: number,
  ): boolean => {
    const now = clock.nowMs(),
      since = now - 60_000;
    if (windows.size > 2_000 && now - sweptAt > 10_000) {
      sweptAt = now;
      for (const [k, v] of windows) if (v.every((t) => t <= since)) windows.delete(k);
    }
    const wide = ipv6Prefix(ip, 3);
    const checks: [string, number][] = [
      [keyed(`${kind}:${addressKey(ip)}`), limit],
      ...(wide === undefined
        ? []
        : [[keyed(`${kind}/48:${wide}`), limitPer48] as [string, number]]),
    ];
    const recent = checks.map(
      ([key, max]) => [key, (windows.get(key) ?? []).filter((t) => t > since), max] as const,
    );
    const ok = recent.every(([, times, max]) => times.length < max);
    for (const [key, times] of recent) windows.set(key, ok ? [...times, now] : times);
    return ok;
  };
  const tooMany = (what: string) =>
    new OrderingError(
      429,
      'TOO_MANY_REQUESTS',
      `Too many ${what} from here in a minute. Please wait a moment or call the shop.`,
      true,
    );

  const quoteFor = (
    cart: StorefrontCart,
    menu: StoredMenu,
    fulfillmentType: 'PICKUP' | 'DELIVERY',
    deliveryZoneId: string | undefined,
    scheduledAt: string | undefined,
  ): QuoteResult => {
    // The channel, the time and the shop are ours to say, never the customer's. Priced now,
    // as the hub does; combos at the chosen time, as the hub judges them (`comboWindowAt`).
    const context = PricingContextSchema.parse({
      locationId: menu.document.locationId,
      at: clock.nowIso(),
      channel: 'WEB',
      fulfillmentType,
      timeZone: menu.timeZone,
      ...(scheduledAt === undefined ? {} : { comboWindowAt: scheduledAt }),
      ...(deliveryZoneId === undefined ? {} : { deliveryZoneId }),
    });
    // A quote never judges the last-order time: only the order route does, at the scheduled
    // time when there is one, so a customer can still build tomorrow's order tonight. For
    // an order for later the engine's "open now" check is off too (A6-04): the engine has no
    // option to judge hours at another time, and the order route checks the hours at the
    // chosen time itself.
    const document =
      scheduledAt === undefined
        ? { ...menu.document, lastOrder: {} }
        : { ...menu.document, lastOrder: {}, hours: {} };
    return price(asCart(cart), document, context);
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
    await store.saveHeartbeat({
      at: clock.now(),
      accepting: body.accepting,
      delivery: body.delivery,
      texts: body.texts,
      ...(body.phoneOrders === undefined ? {} : { phoneOrders: body.phoneOrders }),
    });
    // The hub's regular call is also the service's clock tick: what can no longer be
    // answered is closed, and old customer data goes.
    await sweepOrders(store, clock, {
      takeWithinMs: takeWithin,
      claimedStaleMs: claimedStale,
      keepClosedMs: keepClosed,
      aiStore,
      aiCreateWaitMs: aiSettings.createWaitMs,
    });
    // What menu this service holds: a hub that sees another (or none) sends its own again.
    return { receivedAt: clock.nowIso(), menuVersionId: (await store.menu())?.versionId ?? null };
  });

  // ---- The customer's side ---------------------------------------------------------

  app.get('/v1/store', async () => {
    const { menu, reason, delivery, texts } = await state();
    return {
      name: menu?.storeName ?? null,
      phone: menu?.phone ?? null,
      accepting: reason === 'OK',
      reason,
      delivery: reason === 'OK' && delivery,
      // M8-T07b: the page shows its "Text me" box only while the shop can send one.
      texts,
      // M8-T08: which menu the shop has now, so an open page reloads it when the shop
      // publishes a change (an item sold out, a new price) instead of showing the old one.
      menuVersionId: menu?.versionId ?? null,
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
      document: storefrontMenu(menu.document),
    };
  });

  app.post('/v1/quote', async (request): Promise<QuoteResult & { menuVersionId?: string }> => {
    if (
      !allow(
        'quote',
        request.ip,
        options.quotesPerMinute ?? 60,
        options.quotesPerMinutePer48 ?? 120,
      )
    )
      throw tooMany('requests');
    const body = parse(StorefrontQuoteSchema, request.body);
    const { menu } = await open();
    const result = quoteFor(
      body.cart,
      menu,
      body.fulfillmentType,
      body.deliveryZoneId,
      body.scheduledAt,
    );
    return result.ok ? { ...result, menuVersionId: menu.versionId } : result;
  });

  // ---- Orders (M8-T04a) --------------------------------------------------------------

  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const statusSecret =
    options.statusSecret === undefined
      ? createHmac('sha256', options.hubKey).update('order-status-token').digest()
      : Buffer.from(options.statusSecret);
  // Derived, not stored: a repeat of the same press gets the same secret back.
  const tokenFor = (orderId: string) =>
    createHmac('sha256', statusSecret).update(orderId).digest('base64url');
  const cutoff = () => new Date(clock.nowMs() - takeWithin);
  /**
   * Closes, before an order is read or counted, a claimed one the hub has held past its
   * stale time without answering: it is never shown as "the shop has your order" for longer,
   * and a late answer finds it closed.
   */
  const closeOverdue = () =>
    store.closeOverdue(cutoff(), new Date(clock.nowMs() - claimedStale), clock.now());
  /** Taken by the hub and closed without its answer (see `claimedStaleMs`). */
  const unanswered = (order: StoredOrder) => order.status === 'EXPIRED' && order.claimedAt !== null;

  app.post('/v1/orders', async (request, reply): Promise<OnlineOrderPlaced> => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 16 || key.length > 128)
      throw new OrderingError(400, 'VALIDATION_FAILED', 'An idempotency key is required');
    const body = parse(OnlineOrderRequestSchema, request.body);
    const keyHashHex = sha(key),
      bodyHash = sha(JSON.stringify(body));
    const answer = (order: StoredOrder): OnlineOrderPlaced => {
      if (order.bodyHash !== bodyHash)
        throw new OrderingError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This request key was already used for a different order',
        );
      void reply.status(201);
      return { orderId: order.id, statusToken: tokenFor(order.id), status: order.status };
    };
    // A repeat of a stored press is answered as it was, whatever the shop's state is now,
    // and does not count against the address.
    const prior = await store.orderByKey(keyHashHex);
    if (prior !== undefined) return answer(prior);
    // Refused before any pricing work: an address over its limit costs the service nothing.
    if (
      !allow('order', request.ip, options.ordersPerMinute ?? 6, options.ordersPerMinutePer48 ?? 12)
    )
      throw tooMany('orders');
    const { menu, delivery, texts } = await open();
    if (body.fulfillment.type === 'DELIVERY' && !delivery)
      throw new OrderingError(
        409,
        'DELIVERY_UNAVAILABLE',
        'Online delivery orders are not available right now. Order for pickup, or call the shop.',
      );
    if (body.cart.lines.length === 0)
      throw new OrderingError(422, 'CART_EMPTY', 'There is nothing in this order');
    // An order for later: a time the shop can keep. Sooner than the lead time is an order
    // for now; the shop must be open then (no hours on the menu means no such limit).
    const wanted = body.fulfillment.scheduledAt;
    if (wanted !== undefined) {
      const ahead = Date.parse(wanted) - clock.now().getTime();
      if (ahead < (options.scheduleLeadMs ?? 20 * 60_000))
        throw new OrderingError(
          422,
          'SCHEDULE_TOO_SOON',
          'That time is too soon. Choose a later time, or as soon as possible.',
        );
      if (ahead > (options.scheduleAheadMs ?? 48 * 60 * 60_000))
        throw new OrderingError(
          422,
          'SCHEDULE_TOO_FAR',
          'Online orders can be placed for today or tomorrow. For a later day, please call the shop.',
        );
      if (!isStoreOpen(menu.document.hours, localParts(wanted, menu.timeZone)))
        throw new OrderingError(
          422,
          'SCHEDULE_CLOSED',
          'The shop is closed at that time. Please choose another time.',
        );
    }
    // Last-order times: an order for now is judged at the clock, an order for later at its own
    // time (so tomorrow lunch is fine at 11 pm tonight).
    const passed = pastLastOrder(
      menu.document.lastOrder,
      localParts(wanted ?? clock.nowIso(), menu.timeZone),
      body.fulfillment.type,
    );
    if (passed !== undefined)
      throw new OrderingError(
        422,
        wanted === undefined ? 'AFTER_LAST_ORDER' : 'SCHEDULE_AFTER_LAST_ORDER',
        wanted === undefined
          ? `${lastOrderMessage(passed)}. You can choose a time tomorrow, or call the shop.`
          : `${lastOrderMessage(passed)}. Please choose an earlier time.`,
      );
    // `wanted` was checked against the hours above, so the engine need not judge "open now".
    const quote = quoteFor(
      body.cart,
      menu,
      body.fulfillment.type,
      body.fulfillment.deliveryZoneId,
      wanted,
    );
    if (!quote.ok)
      throw new OrderingError(
        422,
        'CART_NOT_PRICEABLE',
        'This order cannot be placed as it is',
        false,
        {
          errors: quote.errors,
        },
      );
    if (quote.totalCents !== body.expectedTotalCents)
      throw new OrderingError(
        409,
        'PRICE_CHANGED',
        'The total changed since you last saw it. Please check the new total.',
        false,
        { totalCents: quote.totalCents },
      );
    // One order waiting per phone number: a second one from the same number is most often a
    // change of mind, which the shop handles best on the phone; and junk orders cannot fill
    // the shop's queue under one number.
    await closeOverdue();
    const phoneHash = keyed(`phone:${body.customer.phone}`);
    const alreadyWaiting = () =>
      new OrderingError(
        409,
        'ORDER_ALREADY_WAITING',
        menu.phone === null
          ? 'You already have an order waiting. Call the shop to change it.'
          : `You already have an order waiting. Call the shop at ${menu.phone} to change it.`,
      );
    // Checked here to refuse early, and again by the store as it saves (below).
    if ((await store.waitingForPhone(phoneHash, cutoff())) >= maxWaitingPerPhone)
      throw alreadyWaiting();
    // The shop can only look at so many at once; past that a phone call is faster for everyone.
    // Counted: every order the shop has not answered yet, also the ones the hub already
    // claimed (it claims each within seconds); overdue ones were closed just above. A repeat
    // of a stored press was answered before this and is never counted as new.
    if ((await store.waiting(cutoff())) >= maxWaiting)
      throw new OrderingError(
        503,
        'SHOP_BUSY',
        'The shop has a lot of online orders waiting. Please try again in a few minutes, or call.',
        true,
      );
    // M8-T07b: a yes to a text the shop cannot send (a page open since before texts were
    // switched off, or an older hub) is not kept. The press keeps its own hash either way.
    const { textOptIn, ...rest } = body;
    const kept: OnlineOrderRequest =
      texts && textOptIn !== undefined ? { ...rest, textOptIn } : rest;
    // Two copies of one press arriving together: the store keeps one, both get it. Two
    // different presses from one phone together: the store counts and saves in one step, so
    // only one gets in (the check above alone would let both through).
    const saved = await store
      .createOrder(
        {
          id: ids.next(),
          keyHash: keyHashHex,
          bodyHash,
          receivedAt: clock.now(),
          claimedAt: null,
          closedAt: null,
          phoneHash,
          status: 'RECEIVED',
          menuVersionId: menu.versionId,
          quotedTotalCents: quote.totalCents,
          request: kept,
          result: null,
        },
        { max: maxWaitingPerPhone, cutoff: cutoff() },
      )
      .catch((error: unknown) => {
        throw error instanceof PhoneLimitReached ? alreadyWaiting() : error;
      });
    return answer(saved.order);
  });

  app.get('/v1/orders/:id', async (request): Promise<OnlineOrderStatusView> => {
    const id = parse(IdParams, request.params).id.toLowerCase();
    const presented = request.headers['x-order-token'];
    const expected = Buffer.from(tokenFor(id));
    const given = Buffer.from(typeof presented === 'string' ? presented : '');
    // The secret is checked first, the same way for an id that exists and one that does not.
    const mine = given.length === expected.length && timingSafeEqual(given, expected);
    if (mine) await closeOverdue();
    const order = mine ? await store.order(id, cutoff(), clock.now()) : undefined;
    if (order === undefined) throw new OrderingError(404, 'ORDER_NOT_FOUND', 'Order not found');
    const accepted = order.result?.outcome === 'ACCEPTED' ? order.result : null;
    // Nobody knows whether the shop made an order it took and never answered: the page says
    // only that, and to call. (The status stays EXPIRED; these words tell the two apart.)
    const reason =
      order.result?.outcome === 'REFUSED'
        ? order.result.reason
        : unanswered(order)
          ? UNCONFIRMED_MESSAGE
          : null;
    return {
      orderId: order.id,
      status: order.status,
      fulfillmentType: order.request.fulfillment.type,
      ...(order.request.fulfillment.scheduledAt === undefined
        ? {}
        : { scheduledAt: order.request.fulfillment.scheduledAt }),
      totalCents: accepted?.totalCents ?? order.quotedTotalCents,
      displayNumber: accepted?.displayNumber ?? null,
      refusedReason: reason,
    };
  });

  // The hub's side of an order: list what waits, say "I am taking this one", then answer.
  // The hub claims BEFORE it creates its own order: an order that expired is never made.
  app.get('/v1/hub/orders', async (request): Promise<{ orders: OnlineOrderForHub[] }> => {
    requireHub(request);
    await closeOverdue();
    const { received, claimed } = await store.openOrders(cutoff(), clock.now(), 50);
    return {
      orders: [...received, ...claimed].map((o) => ({
        id: o.id,
        receivedAt: o.receivedAt.toISOString(),
        status: o.status === 'CLAIMED' ? 'CLAIMED' : 'RECEIVED',
        menuVersionId: o.menuVersionId,
        quotedTotalCents: o.quotedTotalCents,
        request: o.request,
      })),
    };
  });

  const closedUnanswered = () =>
    new OrderingError(
      409,
      'ORDER_CLOSED_UNANSWERED',
      'This order was closed because the shop did not answer it in time',
    );
  const found = (order: StoredOrder | undefined): StoredOrder => {
    if (order === undefined) throw new OrderingError(404, 'ORDER_NOT_FOUND', 'Order not found');
    return order;
  };
  const sameResult = (a: OnlineOrderResult | null, b: OnlineOrderResult): boolean =>
    a !== null &&
    (a.outcome === 'ACCEPTED' && b.outcome === 'ACCEPTED'
      ? a.hubOrderId === b.hubOrderId &&
        a.displayNumber === b.displayNumber &&
        a.totalCents === b.totalCents
      : a.outcome === 'REFUSED' && b.outcome === 'REFUSED' && a.reason === b.reason);

  app.post('/v1/hub/orders/:id/claim', async (request) => {
    requireHub(request);
    const id = parse(IdParams, request.params).id.toLowerCase();
    await closeOverdue();
    const order = found(await store.claimOrder(id, cutoff(), clock.now()));
    if (unanswered(order)) throw closedUnanswered();
    if (order.status === 'EXPIRED')
      throw new OrderingError(409, 'ORDER_EXPIRED', 'This order was not taken in time');
    if (order.status !== 'CLAIMED')
      throw new OrderingError(409, 'ORDER_SETTLED', 'This order was already answered');
    return { id: order.id, status: order.status };
  });

  app.post('/v1/hub/orders/:id/result', async (request) => {
    requireHub(request);
    const id = parse(IdParams, request.params).id.toLowerCase();
    const body = parse(OnlineOrderResultSchema, request.body);
    await closeOverdue();
    const before = found(await store.order(id, cutoff(), clock.now()));
    // A hub answering after the order was closed unanswered (it was away for hours) is told
    // so, and nothing changes: the customer was already told to call, and is never told
    // something else afterwards. The hub takes any 409 as "no longer wanted".
    if (unanswered(before)) throw closedUnanswered();
    if (before.status === 'RECEIVED' || before.status === 'EXPIRED')
      throw new OrderingError(409, 'ORDER_NOT_CLAIMED', 'Claim the order before answering it');
    const order = found(await store.settleOrder(before.id, body, clock.now()));
    // Closed by a sweep between the read and the answer: the same as above.
    if (unanswered(order)) throw closedUnanswered();
    // The same answer again is fine (a lost reply); a different one never replaces it.
    if (!sameResult(order.result, body))
      throw new OrderingError(409, 'ORDER_SETTLED', 'This order was already answered');
    return { id: order.id, status: order.status };
  });

  // A known address asked with a method it does not take: said plainly, with what it takes.
  const ROUTES: Record<string, readonly string[]> = {
    '/v1/hub/menu': ['PUT'],
    '/v1/hub/heartbeat': ['POST'],
    '/v1/hub/orders': ['GET'],
    '/v1/hub/orders/:id/claim': ['POST'],
    '/v1/hub/orders/:id/result': ['POST'],
    '/v1/store': ['GET'],
    '/v1/menu': ['GET'],
    '/v1/quote': ['POST'],
    '/v1/orders': ['POST'],
    '/v1/orders/:id': ['GET'],
  };
  for (const [url, takes] of Object.entries(ROUTES)) {
    const others = (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).filter(
      (m) => !takes.includes(m),
    );
    app.route({
      method: others,
      url,
      handler: (_request, reply) => {
        void reply.header('allow', (takes.includes('GET') ? [...takes, 'HEAD'] : takes).join(', '));
        throw new OrderingError(405, 'METHOD_NOT_ALLOWED', 'This address does not take that');
      },
    });
  }

  // M7-T13 (ADR-0018): the AI phone agent's routes and the hub's side of a phone order.
  installAiRelay(app, {
    aiStore,
    clock,
    settings: aiSettings,
    // Phone orders follow the hub's own word on them, where it gives one (not the website's).
    state: async () => {
      const { menu, reason } = await state();
      if (menu === undefined || reason === 'HUB_SILENT') return { menu, reason };
      const beat = await store.heartbeat();
      return { menu, reason: (beat?.phoneOrders ?? beat?.accepting) === true ? 'OK' : 'PAUSED' };
    },
    requireHub,
    addressKey,
  });

  return app;
}
