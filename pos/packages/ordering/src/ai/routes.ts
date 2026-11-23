import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AI_RELAY_CREATE_WAIT_MS,
  AiOrderCreateRequestSchema,
  AiOrderQuoteRequestSchema,
  AiRelayPullQuerySchema,
  AiRelayResultSchema,
  PricingContextSchema,
  type AiOrderForHub,
  type AiOrderResponse,
  type AiRelayRefusalCode,
  type AiRelayResult,
  type AiStoreStatus,
} from '@cassidys/contracts';
import type { Clock } from '@cassidys/domain';
import { buildAiMenu, clarifyForAgent, price, storeMessage, storeStatus } from '@cassidys/pricing';
import type { StoredMenu } from '../store';
import type { AiFulfillment, AiRelayStore, StoredAiOrder } from './store';
import {
  AiRelayError,
  MinuteLimiter,
  aiRelayOrderId,
  canonicalJson,
  matchesEtag,
  menuChecksum,
  parseWith,
} from './support';

/**
 * M7-T13 (ADR-0018): the AI phone agent's routes on the ordering service, and the three the
 * hub uses to pull, claim and answer a phone order (contract: packages/contracts/src/ai-relay.ts).
 *
 * Towards the agent these are the hub's own routes (apps/api/src/routes/ai-orders.ts and
 * menu.ts): the same paths, bodies, answers and error codes, priced by the same pure
 * functions of @cassidys/pricing on the menu the hub pushed. What only the relay says:
 * 409 AI_ORDER_NOT_PLACED, 504 AI_ORDER_UNCONFIRMED, 503 AI_STORE_OFFLINE, and 501
 * AI_NOT_AVAILABLE_HERE for revise, cancel and transcripts (not built here yet).
 */

/** Failed agent-key checks one address may make in a minute; then 429 before any comparison. */
export const AI_KEY_FAILURES_PER_MINUTE = 10;
/** The most hub requests held open at once; more are answered at once. */
export const AI_MAX_HELD_PULLS = 4;
/** The most phone orders listed to the hub in one answer (the contract's maximum). */
export const AI_PULL_MAX = 20;
/**
 * A RECEIVED order older than its wait plus this is left from a wait that never ended (a
 * restart): it is no longer listed, a claim withdraws it, and the sweep withdraws it.
 */
export const AI_ORPHAN_MARGIN_MS = 5_000;
/** A CLAIMED order counts as waiting (for the cap) this long after its claim. */
export const AI_CLAIMED_COUNTS_MS = 60_000;
/**
 * How often a waiting create reads its order again, and a held hub request looks for new
 * orders. One instance wakes them at once in memory; with several instances behind one
 * PostgreSQL store, the order may be claimed and answered through another instance, and
 * this poll is how the wait sees it.
 */
export const AI_CREATE_POLL_MS = 150;
export const AI_HOLD_POLL_MS = 250;

/** The hub's note length and how it writes the AI note (apps/api ai-orders.ts `orderNote`). */
const NOTE_MAX = 500;
const SEPARATOR = ' · ';

const NOT_READY_MESSAGE =
  "We can't take phone orders right now. Please call back in a few minutes.";

export interface AiRelaySettings {
  /** The agent's secret (X-Api-Key). Undefined: the agent's routes do not exist (404). */
  agentKey: string | undefined;
  createsPerMinute: number;
  quotesPerMinute: number;
  maxItems: number;
  maxTotalCents: number;
  /** AI orders that may wait for the hub at once; beyond it 503 AI_STORE_OFFLINE. */
  maxWaiting: number;
  /** How long a create waits for the hub's answer. */
  createWaitMs: number;
  pollMs: number;
  holdPollMs: number;
}

export const DEFAULT_AI_RELAY_SETTINGS: Omit<AiRelaySettings, 'agentKey'> = {
  createsPerMinute: 20,
  quotesPerMinute: 120,
  maxItems: 30,
  maxTotalCents: 30_000,
  maxWaiting: 10,
  createWaitMs: AI_RELAY_CREATE_WAIT_MS,
  pollMs: AI_CREATE_POLL_MS,
  holdPollMs: AI_HOLD_POLL_MS,
};

export interface AiRelayDeps {
  aiStore: AiRelayStore;
  clock: Clock;
  settings: AiRelaySettings;
  /** The service's own reading of the shop: menu, hub heartbeat, paused. */
  state: () => Promise<{ menu: StoredMenu | undefined; reason: string }>;
  /** The hub's Bearer check of the service (throws the service's 401). */
  requireHub: (request: FastifyRequest) => void;
  /** One address for limits (an IPv6 /64). */
  addressKey: (ip: string) => string;
}

const NOT_PRICEABLE = 'The order cannot be priced as it stands; fix the listed problems and retry';

/** Where the hub's own AI route answers a refusal code (apps/api ai-orders.ts and its errors). */
const REFUSAL: Record<AiRelayRefusalCode, { status: number; code: string; retryable: boolean }> = {
  PRICE_CHANGED: { status: 409, code: 'AI_ORDER_PRICE_CHANGED', retryable: false },
  ORDER_NOT_PRICEABLE: { status: 422, code: 'ORDER_NOT_PRICEABLE', retryable: false },
  // The hub's route answers these two as ORDER_NOT_PRICEABLE with the reasons in `details`, so
  // the agent is told the same here; the finer code stays in this service's own record.
  ITEM_UNAVAILABLE: { status: 422, code: 'ORDER_NOT_PRICEABLE', retryable: false },
  STORE_CLOSED: { status: 422, code: 'ORDER_NOT_PRICEABLE', retryable: false },
  AI_ORDER_TOO_LARGE: { status: 422, code: 'AI_ORDER_TOO_LARGE', retryable: false },
  AI_FULFILLMENT_NOT_SUPPORTED: {
    status: 422,
    code: 'AI_FULFILLMENT_NOT_SUPPORTED',
    retryable: false,
  },
  AI_NOTE_TOO_LONG: { status: 400, code: 'AI_NOTE_TOO_LONG', retryable: false },
  HUB_CANNOT_TAKE_IT: { status: 503, code: 'AI_STORE_OFFLINE', retryable: true },
};

const IdParams = z.object({ id: z.uuid() });
const IDEMPOTENCY_HEADER = 'idempotency-key';
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Adds the AI relay to the ordering app. Called once by `buildOrderingApp`, before it is
 * ready. The routes live in their own scope with an error handler that answers the hub's
 * error shape; any other error goes on to the service's own handler.
 */
export function installAiRelay(app: FastifyInstance, deps: AiRelayDeps): void {
  const { aiStore, clock, settings } = deps;
  const createWait = settings.createWaitMs;
  const orphanCutoff = () => new Date(clock.nowMs() - createWait - AI_ORPHAN_MARGIN_MS);

  // ---- In-process wake-ups ---------------------------------------------------------
  // One instance: a create's wait and a held hub request wake the moment the other side
  // acts. Several instances: each also reads the store every `pollMs` / `holdPollMs`.
  const settledWaiters = new Map<string, Set<() => void>>();
  const receivedWaiters = new Set<() => void>();
  let closing = false;
  const stopping = () => closing;
  const wakeOrder = (id: string) => {
    for (const wake of settledWaiters.get(id) ?? []) wake();
  };
  const wakeHub = () => {
    for (const wake of receivedWaiters) wake();
  };
  /** Sleeps up to `ms`, ending early when `waiters` is woken, or the service closes. */
  const nap = (waiters: Set<() => void>, ms: number, extra?: (wake: () => void) => () => void) =>
    new Promise<void>((resolve) => {
      let undo = (): void => undefined;
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        undo();
        resolve();
      };
      const timer = setTimeout(wake, Math.max(0, ms));
      waiters.add(wake);
      if (extra !== undefined) undo = extra(wake);
    });
  const napOrder = (id: string, ms: number) => {
    const set = settledWaiters.get(id) ?? new Set<() => void>();
    settledWaiters.set(id, set);
    return nap(set, ms).finally(() => {
      if (set.size === 0) settledWaiters.delete(id);
    });
  };
  // The service is stopping: held hub requests answer now, and creates stop waiting (an
  // unclaimed order is withdrawn, a claimed one answers "not confirmed").
  app.addHook('preClose', (done) => {
    closing = true;
    wakeHub();
    for (const id of [...settledWaiters.keys()]) wakeOrder(id);
    done();
  });

  // ---- The agent's key -------------------------------------------------------------
  const agentKey = settings.agentKey;
  const agentHash = agentKey === undefined ? undefined : sha256(agentKey);
  /** Which key sent an order: a short hash, so the key itself is never stored. */
  const keyId =
    agentKey === undefined
      ? ''
      : createHash('sha256').update(`ai-relay-key:${agentKey}`).digest('hex').slice(0, 16);
  const failureKey =
    agentKey === undefined
      ? Buffer.alloc(32)
      : createHmac('sha256', agentKey).update('ai-key-failures').digest();
  const failures = new MinuteLimiter(AI_KEY_FAILURES_PER_MINUTE, () => clock.nowMs());
  /**
   * The agent's key, compared in constant time. The right key always passes: an address that
   * failed too often in the last minute is refused only when it fails again (ADR-0018 item 6),
   * so nobody without the key can lock the agent out by failing from its address.
   */
  const requireAgent = (request: FastifyRequest, reply: FastifyReply): void => {
    const raw = request.headers['x-api-key'];
    const presented = typeof raw === 'string' ? raw : '';
    // Always compared, key or none, so the time taken says nothing.
    const right = timingSafeEqual(sha256(presented), agentHash ?? sha256(''));
    if (agentHash !== undefined && presented !== '' && right) return;
    const address = createHmac('sha256', failureKey)
      .update(deps.addressKey(request.ip))
      .digest('hex');
    const wait = failures.blocked(address);
    if (wait !== undefined) {
      void reply.header('retry-after', String(wait));
      throw new AiRelayError(
        429,
        'TOO_MANY_REQUESTS',
        `Too many failed key checks from this address; try again in ${String(wait)} seconds`,
        { retryable: true, details: { retryAfterSeconds: wait } },
      );
    }
    failures.add(address);
    if (presented === '')
      throw new AiRelayError(
        401,
        'INTEGRATION_KEY_REQUIRED',
        'Send the integration key as X-Api-Key',
      );
    throw new AiRelayError(
      401,
      'INTEGRATION_KEY_INVALID',
      'This integration key is not valid here',
    );
  };

  // ---- The hub's rules, as its AI route applies them --------------------------------
  const nowMs = () => clock.nowMs();
  const createLimit = new MinuteLimiter(settings.createsPerMinute, nowMs);
  const quoteLimit = new MinuteLimiter(settings.quotesPerMinute, nowMs);
  const paced = (limiter: MinuteLimiter, reply: FastifyReply) => {
    const taken = limiter.take(keyId);
    if (taken.ok) return;
    void reply.header('retry-after', String(taken.retryAfterSeconds));
    throw new AiRelayError(
      429,
      'AI_RATE_LIMITED',
      `Too many requests from this agent; try again in ${String(taken.retryAfterSeconds)} seconds`,
      { retryable: true, details: { retryAfterSeconds: taken.retryAfterSeconds } },
    );
  };
  interface SizedCart {
    lines: readonly { quantity?: number }[];
  }
  /**
   * The item limit needs no price, so it is checked on every cart, priced or not, as the hub
   * does (`aiOrderTools` in apps/api): a cart that cannot be priced must not slip past it.
   */
  const withinItems = (cart: SizedCart) => {
    withinSize(cart, 0);
  };
  const withinSize = (cart: SizedCart, totalCents: number) => {
    const items = cart.lines.reduce((n, l) => n + (l.quantity ?? 1), 0);
    if (items > settings.maxItems || totalCents > settings.maxTotalCents)
      throw new AiRelayError(
        422,
        'AI_ORDER_TOO_LARGE',
        `This order is larger than the phone agent may take (over ${String(settings.maxItems)} items or $${(settings.maxTotalCents / 100).toFixed(2)}): transfer the caller to staff`,
        { details: { items, totalCents } },
      );
  };
  const pickupOnly = (type: AiFulfillment['type']) => {
    if (type !== 'PICKUP')
      throw new AiRelayError(
        422,
        'AI_FULFILLMENT_NOT_SUPPORTED',
        'AI phone orders are pickup only for now; delivery comes with address matching',
      );
  };
  /** The note the hub will write ("AI phone order for <name> · <note>"): too long is refused. */
  const noteFits = (callerName: string | undefined, fulfillment: AiFulfillment) => {
    const prefix = `AI phone order${callerName === undefined ? '' : ` for ${callerName}`}`;
    const own = fulfillment.note ?? '';
    if (own === '') return;
    const room = NOTE_MAX - prefix.length - SEPARATOR.length;
    if (own.length > room)
      throw new AiRelayError(
        400,
        'AI_NOTE_TOO_LONG',
        `Keep the note to ${String(room)} characters or fewer`,
      );
  };
  /**
   * The context the hub prices an AI order with: the shop's location and zone, now, the
   * AI_PHONE channel. `comboWindowAt` only as the hub's order creation sets it (an order for
   * later is judged at its time); the hub's quote leaves it out.
   */
  const pricingContext = (menu: StoredMenu, type: AiFulfillment['type'], scheduledAt?: string) =>
    PricingContextSchema.parse({
      locationId: menu.document.locationId,
      at: clock.nowIso(),
      channel: 'AI_PHONE',
      fulfillmentType: type,
      timeZone: menu.timeZone,
      ...(scheduledAt === undefined ? {} : { comboWindowAt: scheduledAt }),
    });
  const when = (menu: StoredMenu) => ({ at: clock.nowIso(), timeZone: menu.timeZone });

  /** The menu, when the shop can take phone orders now; otherwise the refusal. */
  const openMenu = async (): Promise<StoredMenu> => {
    const { menu, reason } = await deps.state();
    if (menu === undefined)
      throw new AiRelayError(503, 'MENU_NOT_PUBLISHED', 'No menu has been published yet', {
        retryable: true,
      });
    if (reason !== 'OK') throw offline();
    return menu;
  };
  const offline = () =>
    new AiRelayError(
      503,
      'AI_STORE_OFFLINE',
      "The shop can't take phone orders right now. Tell the caller to call the shop, or try again in a few minutes.",
      { retryable: true },
    );

  /** The menu schema, its tag, worked out once per published version. */
  let schemaCache: { versionId: string; etag: string; body: unknown } | undefined;
  const schemaOf = (menu: StoredMenu) => {
    if (schemaCache?.versionId !== menu.versionId)
      schemaCache = {
        versionId: menu.versionId,
        // As the hub: the version id is in the tag, so a republished menu gets a new one.
        etag: `"ai-menu-v1-${menu.versionId}-${menuChecksum(menu.document)}"`,
        body: buildAiMenu(menu.document, {
          menuVersionId: menu.versionId,
          version: menu.version,
          publishedAt: new Date(menu.publishedAt).toISOString(),
        }),
      };
    return schemaCache;
  };

  // ---- Answers to a create -----------------------------------------------------------
  const notPlaced = () =>
    new AiRelayError(
      409,
      'AI_ORDER_NOT_PLACED',
      'The shop did not take this order in time, so nothing was placed. Tell the caller, and transfer them to the shop.',
    );
  const unconfirmed = () =>
    new AiRelayError(
      504,
      'AI_ORDER_UNCONFIRMED',
      'The shop has this order but has not confirmed it yet, so it may already be on the shop system. Do not place it again under a new id: transfer the caller to staff, or ask again with the same externalOrderId.',
      { retryable: true },
    );
  const refused = (result: Extract<AiRelayResult, { outcome: 'REFUSED' }>) => {
    const how = REFUSAL[result.code];
    const message =
      result.code === 'ITEM_UNAVAILABLE' || result.code === 'STORE_CLOSED'
        ? NOT_PRICEABLE
        : result.message;
    return new AiRelayError(how.status, how.code, message, {
      retryable: how.retryable,
      // The hub's own details (for ORDER_NOT_PRICEABLE: errors and clarifications) as given;
      // nothing of the hub's inner state when it could not take the order at all.
      ...(result.details === undefined || how.status >= 500 ? {} : { details: result.details }),
    });
  };
  const answerOf = (
    order: StoredAiOrder,
    reply: FastifyReply,
    replay: boolean,
  ): AiOrderResponse => {
    const result = order.result;
    if (order.status === 'PLACED' && result?.outcome === 'PLACED') {
      void reply.status(201);
      if (replay) void reply.header('idempotent-replayed', 'true');
      return result.order;
    }
    if (order.status === 'REFUSED' && result?.outcome === 'REFUSED') throw refused(result);
    if (order.status === 'WITHDRAWN') throw notPlaced();
    throw unconfirmed();
  };
  /**
   * Waits up to the create wait for the hub's result. At the end, in one atomic step, an
   * order nobody claimed is withdrawn (it can never be claimed afterwards); a claimed one
   * stays claimed. A claim racing that step ends as exactly one of the two.
   */
  const outcome = async (id: string): Promise<StoredAiOrder | undefined> => {
    const until = performance.now() + createWait;
    for (;;) {
      const order = await aiStore.aiOrder(id);
      if (order === undefined || ['PLACED', 'REFUSED', 'WITHDRAWN'].includes(order.status))
        return order;
      const left = until - performance.now();
      if (left <= 0 || closing) break;
      await napOrder(id, Math.min(left, settings.pollMs));
    }
    return aiStore.withdrawAiOrder(id, clock.now());
  };

  const forHub = (o: StoredAiOrder): AiOrderForHub => ({
    id: o.id,
    externalOrderId: o.externalOrderId,
    receivedAt: o.receivedAt.toISOString(),
    caller: {
      ...(o.callerName === null ? {} : { name: o.callerName }),
      ...(o.callerPhone === null ? {} : { phone: o.callerPhone }),
    },
    fulfillment: o.fulfillment,
    cart: o.cart,
    menuVersionId: o.menuVersionId,
    quotedTotalCents: o.quotedTotalCents,
  });

  let held = 0;

  void app.register((scope, _opts, done) => {
    // The hub's error body for our own refusals; anything else (a 401 from the hub check,
    // a body that is not JSON) goes on to the service's handler.
    scope.setErrorHandler((error, request, reply) => {
      if (!(error instanceof AiRelayError)) throw error;
      void reply.status(error.status).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
          ...(error.path === undefined ? {} : { path: error.path }),
          retryable: error.retryable,
          requestId: request.id,
        },
      });
    });

    // ---- The agent's side (only with an agent key) -----------------------------------
    if (agentKey !== undefined) {
      scope.get('/v1/integrations/ai/menu-schema', async (request, reply) => {
        requireAgent(request, reply);
        const { menu } = await deps.state();
        if (menu === undefined)
          throw new AiRelayError(
            503,
            'MENU_NOT_PUBLISHED',
            'No menu has been published for this location yet',
            { retryable: true },
          );
        const { etag, body } = schemaOf(menu);
        // `private`: the answer needs the agent's key, so a shared cache must not keep it.
        void reply.header('cache-control', 'private, no-cache');
        void reply.header('etag', etag);
        if (matchesEtag(request.headers['if-none-match'], etag)) return reply.status(304).send();
        return body;
      });

      scope.get(
        '/v1/integrations/ai-orders/status',
        async (request, reply): Promise<AiStoreStatus> => {
          requireAgent(request, reply);
          const { menu, reason } = await deps.state();
          const at = clock.nowIso();
          if (menu === undefined || reason !== 'OK')
            return {
              now: at,
              // Without a menu the service does not know the shop's zone.
              timeZone: menu?.timeZone ?? 'UTC',
              status: 'NOT_READY',
              acceptingOrders: false,
              retryAfterSeconds: 60,
              message: NOT_READY_MESSAGE,
            };
          const s = storeStatus(menu.document.hours, at, menu.timeZone, {
            lastOrder: menu.document.lastOrder,
          });
          return {
            now: at,
            timeZone: menu.timeZone,
            status: s.open ? 'OPEN' : 'CLOSED',
            acceptingOrders: s.open,
            ...(s.closesAt === undefined ? {} : { closesAt: s.closesAt }),
            ...(s.opensAt === undefined ? {} : { opensAt: s.opensAt }),
            message: storeMessage(s),
          };
        },
      );

      scope.post('/v1/integrations/ai-orders/quote', async (request, reply) => {
        requireAgent(request, reply);
        paced(quoteLimit, reply);
        const body = parseWith(AiOrderQuoteRequestSchema, request.body, 'body');
        pickupOnly(body.fulfillment.type);
        const menu = await openMenu();
        withinItems(body.cart);
        const result = price(
          { ...body.cart, couponCodes: [] },
          menu.document,
          pricingContext(menu, body.fulfillment.type),
        );
        if (result.ok) withinSize(body.cart, result.totalCents);
        return result.ok
          ? { ...result, menuVersionId: menu.versionId }
          : {
              ...result,
              clarifications: clarifyForAgent(result.errors, body.cart, menu.document, when(menu)),
            };
      });

      scope.post('/v1/integrations/ai-orders', async (request, reply) => {
        const started = performance.now();
        requireAgent(request, reply);
        const header = request.headers[IDEMPOTENCY_HEADER];
        const key = Array.isArray(header) ? header[0] : header;
        if (key === undefined || key === '')
          throw new AiRelayError(
            400,
            'IDEMPOTENCY_KEY_REQUIRED',
            `This request needs an ${IDEMPOTENCY_HEADER} header so a retry can never run it twice`,
            { path: IDEMPOTENCY_HEADER },
          );
        if (!KEY_PATTERN.test(key))
          throw new AiRelayError(
            400,
            'IDEMPOTENCY_KEY_INVALID',
            'Idempotency-Key must be 1-128 characters of A-Z a-z 0-9 . _ : -',
            { path: IDEMPOTENCY_HEADER },
          );
        const requestHash = sha256(canonicalJson(request.body ?? null)).toString('hex');
        const reused = () =>
          new AiRelayError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different request',
            { path: IDEMPOTENCY_HEADER },
          );
        const log = (event: string, order: StoredAiOrder | undefined, extra: object = {}) => {
          request.log.info(
            {
              event,
              aiOrderId: order?.id,
              attempt: order?.attempt,
              status: order?.status,
              ms: Math.round(performance.now() - started),
              ...extra,
            },
            'ai order',
          );
        };
        /** An order already open or placed under this id: the same request joins it. */
        const join = async (existing: StoredAiOrder) => {
          if (existing.requestHash !== requestHash) throw reused();
          // A placed order is answered as it was, whatever the shop's state now, for free.
          if (existing.status === 'PLACED') {
            log('ai_order_replayed', existing);
            return answerOf(existing, reply, true);
          }
          paced(createLimit, reply);
          // Left from a wait that never ended (a restart): nobody can claim it any more.
          const order =
            existing.status === 'RECEIVED' &&
            existing.receivedAt.getTime() <= orphanCutoff().getTime()
              ? await aiStore.withdrawAiOrder(existing.id, clock.now())
              : await outcome(existing.id);
          if (order === undefined) throw unconfirmed();
          log('ai_order_answered', order, { joined: true });
          return answerOf(order, reply, false);
        };

        const existing = await aiStore.activeAiOrder(keyId, key);
        if (existing !== undefined) return join(existing);

        // A new try: the hub's checks, in the hub's order.
        paced(createLimit, reply);
        const body = parseWith(AiOrderCreateRequestSchema, request.body, 'body');
        if (key !== body.externalOrderId)
          throw new AiRelayError(
            400,
            'AI_ORDER_ID_MISMATCH',
            'Send the externalOrderId as the Idempotency-Key header',
          );
        pickupOnly(body.fulfillment.type);
        withinItems(body.cart);
        const menu = await openMenu();
        const cart = { ...body.cart, couponCodes: [] };
        const sized = price(cart, menu.document, pricingContext(menu, body.fulfillment.type));
        if (sized.ok) withinSize(body.cart, sized.totalCents);
        noteFits(body.caller.name, body.fulfillment);
        // Priced as the hub's order creation will price it.
        const priced = price(
          cart,
          menu.document,
          pricingContext(menu, body.fulfillment.type, body.fulfillment.scheduledAt),
        );
        if (!priced.ok)
          // Stores nothing: a corrected cart may follow under the same id. Explained against
          // the agent's own cart, as the hub's route does.
          throw new AiRelayError(422, 'ORDER_NOT_PRICEABLE', NOT_PRICEABLE, {
            details: sized.ok
              ? { errors: priced.errors }
              : {
                  errors: sized.errors,
                  clarifications: clarifyForAgent(
                    sized.errors,
                    body.cart,
                    menu.document,
                    when(menu),
                  ),
                },
          });
        const now = clock.now();
        if (
          (await aiStore.waitingAiOrders(
            orphanCutoff(),
            new Date(now.getTime() - AI_CLAIMED_COUNTS_MS),
          )) >= settings.maxWaiting
        )
          throw offline();
        // Two copies arriving together: the store keeps one; the other joins it.
        for (let tries = 0; tries < 3; tries++) {
          const attempt = await aiStore.nextAiAttempt(keyId, key);
          const made = await aiStore.createAiOrder({
            id: aiRelayOrderId(keyId, key, attempt),
            keyId,
            externalOrderId: key,
            attempt,
            requestHash,
            status: 'RECEIVED',
            receivedAt: now,
            claimedAt: null,
            closedAt: null,
            callerName: body.caller.name ?? null,
            callerPhone: body.caller.phone ?? null,
            fulfillment: body.fulfillment,
            cart: body.cart,
            menuVersionId: menu.versionId,
            quotedTotalCents: priced.totalCents,
            result: null,
          });
          if (made.created && made.order !== undefined) {
            log('ai_order_received', made.order);
            wakeHub();
            const order = await outcome(made.order.id);
            if (order === undefined) throw unconfirmed();
            log('ai_order_answered', order);
            return answerOf(order, reply, false);
          }
          if (made.order !== undefined) return join(made.order);
        }
        throw new AiRelayError(
          409,
          'IDEMPOTENCY_IN_PROGRESS',
          'This order is being placed; ask again',
          {
            retryable: true,
            path: IDEMPOTENCY_HEADER,
          },
        );
      });

      // Not through the relay yet (ADR-0018 item 7): a clear refusal, never a silent 404.
      for (const action of ['revise', 'cancel', 'transcript'])
        scope.post(`/v1/integrations/ai-orders/:orderId/${action}`, (request, reply) => {
          requireAgent(request, reply);
          throw new AiRelayError(
            501,
            'AI_NOT_AVAILABLE_HERE',
            'Changing or cancelling a phone order, and call transcripts, are not available through the ordering service yet. Transfer the caller to staff for any change.',
          );
        });
    }

    // ---- The hub's side ----------------------------------------------------------------
    const listed = async () =>
      (await aiStore.receivedAiOrders(orphanCutoff(), AI_PULL_MAX)).map(forHub);

    /**
     * Any phone orders? Answers at once when some wait; otherwise holds the request up to
     * `hold` seconds. Released when an order arrives, the hub hangs up or the service stops.
     */
    scope.get('/v1/hub/ai-orders', async (request, reply): Promise<{ orders: AiOrderForHub[] }> => {
      deps.requireHub(request);
      const { hold } = parseWith(AiRelayPullQuerySchema, request.query, 'query');
      let orders = await listed();
      if (orders.length > 0 || hold === 0 || closing || held >= AI_MAX_HELD_PULLS)
        return { orders };
      held += 1;
      // Set by the hub hanging up (read through an object: it changes inside a callback).
      const hub = { gone: false };
      const hungUp = () => hub.gone;
      const until = performance.now() + hold * 1000;
      try {
        while (orders.length === 0 && !hungUp() && !stopping()) {
          const left = until - performance.now();
          if (left <= 0) break;
          await nap(receivedWaiters, Math.min(left, settings.holdPollMs), (wake) => {
            const hangUp = () => {
              hub.gone = true;
              wake();
            };
            reply.raw.once('close', hangUp);
            return () => reply.raw.off('close', hangUp);
          });
          if (!hungUp()) orders = await listed();
        }
      } finally {
        held -= 1;
      }
      return { orders };
    });

    const found = (order: StoredAiOrder | undefined): StoredAiOrder => {
      if (order === undefined)
        throw new AiRelayError(404, 'AI_ORDER_NOT_FOUND', 'Phone order not found');
      return order;
    };
    const withdrawn = () =>
      new AiRelayError(
        409,
        'AI_ORDER_WITHDRAWN',
        'The agent stopped waiting for this order and it was withdrawn: create nothing',
      );
    const settled = () =>
      new AiRelayError(409, 'AI_ORDER_SETTLED', 'This phone order was already answered');

    /** "I am creating this one." Claimed twice is fine; a withdrawn order is never claimed. */
    scope.post('/v1/hub/ai-orders/:id/claim', async (request) => {
      deps.requireHub(request);
      const id = parseWith(IdParams, request.params, 'params').id.toLowerCase();
      const order = found(await aiStore.claimAiOrder(id, orphanCutoff(), clock.now()));
      if (order.status === 'WITHDRAWN') throw withdrawn();
      if (order.status !== 'CLAIMED') throw settled();
      request.log.info({ event: 'ai_order_claimed', aiOrderId: order.id }, 'ai order');
      return { claimed: true as const };
    });

    /** The hub's answer, once, after a claim. The same again is fine; another never replaces it. */
    scope.post('/v1/hub/ai-orders/:id/result', async (request) => {
      deps.requireHub(request);
      const id = parseWith(IdParams, request.params, 'params').id.toLowerCase();
      const body = parseWith(AiRelayResultSchema, request.body, 'body');
      const before = found(await aiStore.aiOrder(id));
      if (
        body.outcome === 'PLACED' &&
        (body.order.orderId.toLowerCase() !== before.id ||
          body.order.externalOrderId !== before.externalOrderId)
      )
        throw new AiRelayError(
          422,
          'AI_RESULT_MISMATCH',
          'The placed order must carry this phone order id and its externalOrderId',
        );
      const order = found(await aiStore.settleAiOrder(id, body, clock.now()));
      if (order.status === 'WITHDRAWN') throw withdrawn();
      if (order.status === 'RECEIVED')
        throw new AiRelayError(
          409,
          'AI_ORDER_NOT_CLAIMED',
          'Claim the phone order before answering it',
        );
      if (order.result === null || canonicalJson(order.result) !== canonicalJson(body))
        throw settled();
      wakeOrder(order.id);
      request.log.info(
        {
          event: 'ai_order_result',
          aiOrderId: order.id,
          outcome: body.outcome,
          ...(body.outcome === 'REFUSED' ? { code: body.code } : {}),
        },
        'ai order',
      );
      return { id: order.id, status: order.status };
    });

    // A known address asked with a method it does not take: said plainly.
    const takes: Record<string, string> = {
      '/v1/hub/ai-orders': 'GET',
      '/v1/hub/ai-orders/:id/claim': 'POST',
      '/v1/hub/ai-orders/:id/result': 'POST',
      ...(agentKey === undefined
        ? {}
        : {
            '/v1/integrations/ai/menu-schema': 'GET',
            '/v1/integrations/ai-orders/status': 'GET',
            '/v1/integrations/ai-orders/quote': 'POST',
            '/v1/integrations/ai-orders': 'POST',
          }),
    };
    for (const [url, method] of Object.entries(takes))
      scope.route({
        method: (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).filter((m) => m !== method),
        url,
        handler: (_request, reply) => {
          void reply.header('allow', method === 'GET' ? 'GET, HEAD' : method);
          throw new AiRelayError(405, 'METHOD_NOT_ALLOWED', 'This address does not take that');
        },
      });
    done();
  });
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
