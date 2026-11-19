import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import {
  AI_CANCEL_PREFIX,
  AiOrderCancelRequestSchema,
  AiOrderCreateRequestSchema,
  AiOrderQuoteRequestSchema,
  AiOrderReviseRequestSchema,
  PricingContextSchema,
  type AiOrderCreateRequest,
  type AiOrderRequestView,
  type AiOrderResponse,
  type AiStoreStatus,
  type CustomerSelection,
  type Fulfillment,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { clarifyForAgent, price, storeMessage, storeStatus } from '@cassidys/pricing';
import { AiOrderRequestStore, CustomerStore } from '@cassidys/database';
import { callerNameMatches, normalizeCustomerPhone } from '@cassidys/domain';
import { requireIntegration } from '../auth/plugin';
import { canonicalJson, requestFingerprint } from '../idempotency/hash';
import { ApiError, parseWith } from '../errors';
import { MinuteLimiter } from '../integration/rate-limit';
import { commandContext } from '../orders/command-context';
import { IDEMPOTENCY_HEADER } from '../idempotency/plugin';
import { cartEvents, withLineIds } from '../orders/ai-diff';
import { z } from 'zod';

/**
 * AI phone order routes (M7-T03b; design in docs/specifications/AI_ORDERS.md). The agent
 * never sends prices: the hub prices with the published menu. An AI order is a priced
 * AI_PHONE draft that waits for a staff tap before the kitchen sees it (Q-41 default),
 * created by the integration key, never by a person.
 */
const auth = { mode: 'integration', scope: 'ai-orders' } as const;

/**
 * The order id for one (key, externalOrderId): the same call always names the same order,
 * a second guard behind the idempotency record (which expires). UUID version 8 layout.
 */
export function aiOrderId(keyId: string, externalOrderId: string): string {
  const h = createHash('sha256').update(`ai-order:${keyId}:${externalOrderId}`).digest('hex');
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The order note: who the order is for (a first name, as on any pickup ticket) and the
 * agent's own note. The caller's phone stays in ai_order_requests, never on tickets.
 * Too long is refused, never cut (a cut could drop an allergy).
 */
function orderNote(callerName: string | undefined, fulfillment: Fulfillment): string {
  const prefix = `AI phone order${callerName === undefined ? '' : ` for ${callerName}`}`;
  const own = fulfillment.note ?? '';
  if (own === '') return prefix;
  const room = NOTE_MAX - prefix.length - SEPARATOR.length;
  if (own.length > room)
    throw new ApiError(
      400,
      'AI_NOTE_TOO_LONG',
      `Keep the note to ${String(room)} characters or fewer`,
    );
  return `${prefix}${SEPARATOR}${own}`;
}
const SEPARATOR = ' · ';
/** Errors from attaching a matched customer (M7-T06); the order is placed without one. */
const CUSTOMER_ERRORS = new Set([
  'CUSTOMER_VERSION_CONFLICT',
  'CUSTOMER_NOT_FOUND',
  'CUSTOMER_CONTACT_NOT_FOUND',
  'CUSTOMERS_UNAVAILABLE',
]);

/**
 * Whether a stored order is what this request would have created (cart and fulfillment,
 * ignoring line ids and the note the hub writes). Used only when the request record is
 * missing after a crash between creating the order and recording the request.
 */
function sameOrder(existing: OrderSnapshot, body: AiOrderCreateRequest): boolean {
  const shape = (cart: { lines: readonly object[]; declinedComplimentary: readonly string[] }) => ({
    lines: cart.lines.map((line) => {
      const { lineId: _lineId, ...rest } = line as { lineId?: string };
      return rest;
    }),
    declinedComplimentary: [...cart.declinedComplimentary],
  });
  const fulfillment = (f: Fulfillment) => ({ type: f.type, scheduledAt: f.scheduledAt ?? null });
  return (
    requestFingerprint('POST', 'ai-orders', {
      cart: shape(existing.cart),
      fulfillment: fulfillment(existing.fulfillment),
    }) ===
    requestFingerprint('POST', 'ai-orders', {
      cart: shape(body.cart),
      fulfillment: fulfillment(body.fulfillment),
    })
  );
}
const NOTE_MAX = 500;

function statusOf(snapshot: OrderSnapshot): AiOrderResponse['status'] {
  if (snapshot.fulfillmentStatus === 'DRAFT') return 'WAITING_FOR_STAFF';
  return snapshot.fulfillmentStatus === 'CANCELLED' ? 'CANCELLED' : 'SENT';
}

function pickupOnly(type: Fulfillment['type']): void {
  if (type !== 'PICKUP')
    throw new ApiError(
      422,
      'AI_FULFILLMENT_NOT_SUPPORTED',
      'AI phone orders are pickup only for now; delivery comes with address matching',
    );
}

export const aiOrderRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const orders = () => {
    if (app.orders === undefined)
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    return app.orders;
  };
  const requestStore = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'ORDERS_UNAVAILABLE', 'Orders need the hub database', {
        retryable: true,
      });
    return new AiOrderRequestStore(app.db);
  };
  const answer = (snapshot: OrderSnapshot, externalOrderId: string): AiOrderResponse => ({
    orderId: snapshot.id,
    externalOrderId,
    revision: snapshot.revision,
    status: statusOf(snapshot),
    menuVersionId: snapshot.menuVersionId,
    quote: snapshot.quote,
  });
  /** The context the hub prices orders with (order creation uses the same). */
  const pricingContext = (type: Fulfillment['type']) =>
    PricingContextSchema.parse({
      locationId: app.locationId,
      at: app.clock.now().toISOString(),
      channel: 'AI_PHONE',
      fulfillmentType: type,
      // The same time zone order creation prices with (hours, timed prices).
      timeZone: app.location.timeZone,
    });
  /**
   * An order that cannot be priced (M7-T04): price the agent's own cart again with the
   * same menu, so every path points into what it sent, and answer each problem with a
   * question and options for the caller. Anything else is rethrown as it was.
   */
  const explained = async (
    error: unknown,
    cart: AiOrderCreateRequest['cart'],
    type: Fulfillment['type'],
    menuVersionId: string | undefined,
  ): Promise<never> => {
    if (!(error instanceof ApiError && error.code === 'ORDER_NOT_PRICEABLE')) throw error;
    const menu =
      menuVersionId === undefined
        ? await app.menuSource.latest(app.locationId)
        : await app.menuSource.byId(menuVersionId);
    if (menu === undefined) throw error;
    const result = price({ ...cart, couponCodes: [] }, menu.document, pricingContext(type));
    if (result.ok) throw error;
    throw ApiError.unprocessable('ORDER_NOT_PRICEABLE', error.message, {
      details: {
        errors: result.errors,
        clarifications: clarifyForAgent(result.errors, cart, menu.document, when()),
      },
    });
  };

  /**
   * Customers on file with the caller's phone (M7-T06), and the one to attach: only when
   * the phone matches exactly one customer here and the name the caller gave is in that
   * customer's name. A phone alone never attaches (another household member may call);
   * the hub never creates or edits customer records for the agent.
   */
  const callerMatch = async (caller: AiOrderCreateRequest['caller']) => {
    if (caller.phone === undefined || app.db === undefined) return { matches: [] };
    let phone: string;
    try {
      phone = normalizeCustomerPhone(caller.phone);
    } catch {
      return { matches: [] };
    }
    const matches = await new CustomerStore(app.db, app.clock, app.idGen).phoneMatches(
      app.locationId,
      phone,
      3,
    );
    const only = matches.length === 1 ? matches[0] : undefined;
    return {
      matches,
      ...(only !== undefined && callerNameMatches(caller.name, only.name)
        ? {
            attach: {
              customerId: only.customerId,
              customerVersion: only.version,
              phoneId: only.contactId,
            },
          }
        : {}),
    };
  };

  /** Now, in the shop's time zone (a closed store's answer says when it opens). */
  const when = () => ({ at: app.clock.now().toISOString(), timeZone: app.location.timeZone });

  // Risk R-13 (owner policy Q-46): per agent key, a pace and a size the agent may take.
  const nowMs = () => app.clock.now().getTime();
  const createLimit = new MinuteLimiter(app.config.AI_ORDER_CREATES_PER_MINUTE, nowMs);
  const quoteLimit = new MinuteLimiter(app.config.AI_ORDER_QUOTES_PER_MINUTE, nowMs);
  const paced = (limiter: MinuteLimiter, keyId: string, reply: FastifyReply) => {
    const taken = limiter.take(keyId);
    if (taken.ok) return;
    void reply.header('retry-after', String(taken.retryAfterSeconds));
    throw new ApiError(
      429,
      'AI_RATE_LIMITED',
      `Too many requests from this agent; try again in ${String(taken.retryAfterSeconds)} seconds`,
      { retryable: true, details: { retryAfterSeconds: taken.retryAfterSeconds } },
    );
  };
  /** An order bigger than the agent may take is for staff: the caller is transferred. */
  interface SizedCart {
    lines: readonly { quantity?: number }[];
  }
  const itemsIn = (cart: SizedCart) => cart.lines.reduce((n, l) => n + (l.quantity ?? 1), 0);
  /**
   * The item limit needs no price, so it is checked on every cart, priced or not: a cart the
   * hub cannot price right now (the last-order time has passed, an item left the menu) must
   * not slip past it (review of 2026-11-19).
   */
  const withinItems = (cart: SizedCart) => {
    withinSize(cart, 0);
  };
  const withinSize = (cart: SizedCart, totalCents: number) => {
    const items = itemsIn(cart);
    if (items > app.config.AI_ORDER_MAX_ITEMS || totalCents > app.config.AI_ORDER_MAX_TOTAL_CENTS)
      throw ApiError.unprocessable(
        'AI_ORDER_TOO_LARGE',
        `This order is larger than the phone agent may take (over ${String(app.config.AI_ORDER_MAX_ITEMS)} items or $${(app.config.AI_ORDER_MAX_TOTAL_CENTS / 100).toFixed(2)}): transfer the caller to staff`,
        { details: { items, totalCents } },
      );
  };

  /**
   * Whether the shop takes phone orders now (M7-T08): the agent asks at the start of a
   * call and reads `message` to the caller. Any answer means the hub is up.
   */
  app.get(
    '/integrations/ai-orders/status',
    { config: { auth } },
    async (): Promise<AiStoreStatus> => {
      const { at, timeZone } = when();
      const base = { now: at, timeZone };
      const published = await app.menuSource.latest(app.locationId);
      if (published === undefined || app.orders === undefined)
        return {
          ...base,
          status: 'NOT_READY',
          acceptingOrders: false,
          retryAfterSeconds: 60,
          message: "We can't take phone orders right now. Please call back in a few minutes.",
        };
      const s = storeStatus(published.document.hours, at, timeZone);
      return {
        ...base,
        status: s.open ? 'OPEN' : 'CLOSED',
        acceptingOrders: s.open,
        ...(s.closesAt === undefined ? {} : { closesAt: s.closesAt }),
        ...(s.opensAt === undefined ? {} : { opensAt: s.opensAt }),
        message: storeMessage(s),
      };
    },
  );

  app.post('/integrations/ai-orders/quote', { config: { auth } }, async (request, reply) => {
    paced(quoteLimit, requireIntegration(request).keyId, reply);
    const body = parseWith(AiOrderQuoteRequestSchema, request.body, 'body');
    pickupOnly(body.fulfillment.type);
    const published = await app.menuSource.latest(app.locationId);
    if (published === undefined)
      throw new ApiError(503, 'MENU_NOT_PUBLISHED', 'No menu has been published yet', {
        retryable: true,
      });
    withinItems(body.cart);
    const ctx = pricingContext(body.fulfillment.type);
    const result = price({ ...body.cart, couponCodes: [] }, published.document, ctx);
    if (result.ok) withinSize(body.cart, result.totalCents);
    return result.ok
      ? { ...result, menuVersionId: published.id }
      : {
          ...result,
          clarifications: clarifyForAgent(result.errors, body.cart, published.document, when()),
        };
  });

  app.post(
    '/integrations/ai-orders',
    {
      config: {
        auth,
        // One record per (key, externalOrderId): a retry replays the first answer and a
        // changed body under the same id is refused (422 IDEMPOTENCY_KEY_REUSED).
        idempotency: {
          scope: (request: FastifyRequest) => `ai-orders:${requireIntegration(request).keyId}`,
          // A cart the hub could not price stores nothing: the corrected cart may follow
          // under the same call id (M7-T04).
          retryableCodes: ['ORDER_NOT_PRICEABLE', 'AI_ORDER_TOO_LARGE', 'AI_RATE_LIMITED'],
        },
      },
    },
    async (request, reply) => {
      const who = requireIntegration(request);
      paced(createLimit, who.keyId, reply);
      const body = parseWith(AiOrderCreateRequestSchema, request.body, 'body');
      if (request.headers[IDEMPOTENCY_HEADER] !== body.externalOrderId)
        throw new ApiError(
          400,
          'AI_ORDER_ID_MISMATCH',
          'Send the externalOrderId as the Idempotency-Key header',
        );
      pickupOnly(body.fulfillment.type);
      withinItems(body.cart);
      const latest = await app.menuSource.latest(app.locationId);
      if (latest !== undefined) {
        // The same menu and moment the order is about to be priced with: a cart this cannot
        // price is refused by the order service too, so nothing unpriced gets past the limit.
        const sized = price(
          { ...body.cart, couponCodes: [] },
          latest.document,
          pricingContext(body.fulfillment.type),
        );
        if (sized.ok) withinSize(body.cart, sized.totalCents);
      }
      const note = orderNote(body.caller.name, body.fulfillment);
      const id = aiOrderId(who.keyId, body.externalOrderId);
      const actor = { deviceId: `integration:${who.keyId}`, employeeId: null };
      const requestHash = requestFingerprint('POST', 'ai-orders', body);
      const requests = requestStore();
      const record = () =>
        requests.record(
          app.locationId,
          {
            orderId: id,
            keyId: who.keyId,
            externalOrderId: body.externalOrderId,
            requestHash,
            callerName: body.caller.name ?? null,
            // M10-T08: stored in the customer form (+1…), so an erasure or export of the
            // customer with this number finds it; a number that does not parse stays as given.
            callerPhone: canonicalPhone(body.caller.phone),
          },
          app.clock.now(),
        );
      const place = (customer?: NonNullable<CustomerSelection>) =>
        orders().create(
          {
            id,
            channel: 'AI_PHONE',
            fulfillment: { ...body.fulfillment, note },
            // Hub line ids, so a later revision can name each line.
            cart: { ...body.cart, lines: withLineIds(body.cart.lines, new Set()), couponCodes: [] },
            isFirstOrder: false,
          },
          actor,
          customer === undefined ? {} : { customer },
        );
      try {
        const { attach } = await callerMatch(body.caller).catch(() => ({ attach: undefined }));
        let snapshot: OrderSnapshot;
        try {
          snapshot = await place(attach);
        } catch (error) {
          // The attach is best-effort: a customer record that changed or cannot be read
          // never fails the order, and the agent never hears about customer records.
          if (!(attach && error instanceof ApiError && CUSTOMER_ERRORS.has(error.code)))
            throw error;
          snapshot = await place();
        }
        await record();
        return await reply.status(201).send(answer(snapshot, body.externalOrderId));
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'ORDER_EXISTS'))
          return await explained(error, body.cart, body.fulfillment.type, undefined);
        // The idempotency record expired but the order exists: never a second order. The
        // same request answers it as it stands now; a different request is refused.
        const existing = await orders().get(id);
        if (existing?.createdBy.deviceId !== actor.deviceId) throw error;
        const saved = await requests.byExternalId(app.locationId, who.keyId, body.externalOrderId);
        if (saved === undefined) {
          // Created, but the crash came before the request was recorded: accept this
          // request only if it is the same order.
          if (!sameOrder(existing, body))
            throw new ApiError(
              409,
              'AI_ORDER_CHANGED',
              'This call id already has a different order; revise it or use a new call id',
            );
          await record();
        } else if (saved.requestHash !== requestHash)
          throw new ApiError(
            409,
            'AI_ORDER_CHANGED',
            'This call id already has a different order; revise it or use a new call id',
          );
        return reply.status(200).send(answer(existing, body.externalOrderId));
      }
    },
  );
  const ParamsSchema = z.object({ orderId: z.uuid() });
  /** The key's own AI request for this order, or "not found" (never another key's). */
  const mine = async (request: FastifyRequest) => {
    const who = requireIntegration(request);
    const { orderId } = parseWith(ParamsSchema, request.params, 'params');
    const saved = await requestStore().byOrderId(app.locationId, orderId);
    if (saved?.keyId !== who.keyId) throw ApiError.notFound('Order');
    return {
      who,
      orderId,
      saved,
      actor: { deviceId: `integration:${who.keyId}`, employeeId: null },
    };
  };
  /** Own namespace per action and order, so a revise key never collides with a create. */
  const scopedIdempotency = (action: 'revise' | 'cancel') => ({
    scope: (request: FastifyRequest) =>
      `ai-orders:${requireIntegration(request).keyId}:${action}:${String((request.params as { orderId?: unknown }).orderId)}`,
    // A revised cart the hub could not price, or would not take, changed nothing; a corrected
    // one may follow under the same key.
    retryableCodes: ['ORDER_NOT_PRICEABLE', 'AI_ORDER_TOO_LARGE', 'AI_RATE_LIMITED'],
  });

  app.post(
    '/integrations/ai-orders/:orderId/revise',
    { config: { auth, idempotency: scopedIdempotency('revise') } },
    async (request, reply) => {
      // A change is a write like a new order: the same pace and the same size limits, or a
      // small order could be made and then grown past them (audit 2026-11-19, A6-01).
      paced(createLimit, requireIntegration(request).keyId, reply);
      const { orderId, saved, actor } = await mine(request);
      const body = parseWith(AiOrderReviseRequestSchema, request.body, 'body');
      pickupOnly(body.fulfillment.type);
      withinItems(body.cart);
      // Priced as the order service will price the change: on the order's own menu version
      // and as at the time the order was placed. Pricing it on today's menu at this minute
      // let a change through whenever that failed (after the last-order time, say) while the
      // order itself could still be priced.
      const draft = await orders().get(orderId);
      const pinned =
        draft === undefined ? undefined : await app.menuSource.byId(draft.menuVersionId);
      if (draft !== undefined && pinned !== undefined) {
        const sized = price({ ...body.cart, couponCodes: [] }, pinned.document, {
          ...pricingContext(body.fulfillment.type),
          at: draft.createdAt,
        });
        if (sized.ok) withinSize(body.cart, sized.totalCents);
      }
      const note = orderNote(saved.callerName ?? undefined, body.fulfillment);
      try {
        const snapshot = await orders().integrationChange(
          orderId,
          body.expectedRevision,
          actor,
          (current) => {
            const events = cartEvents(current.cart, body.cart);
            const fulfillment = { ...body.fulfillment, note };
            if (canonicalJson(fulfillment) !== canonicalJson(current.fulfillment))
              events.push({ type: 'FulfillmentSet', fulfillment });
            return events;
          },
          commandContext(request),
        );
        return answer(snapshot, saved.externalOrderId);
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'ORDER_NOT_PRICEABLE')) throw error;
        const current = await orders().get(orderId);
        return await explained(error, body.cart, body.fulfillment.type, current?.menuVersionId);
      }
    },
  );

  app.post(
    '/integrations/ai-orders/:orderId/cancel',
    { config: { auth, idempotency: scopedIdempotency('cancel') } },
    async (request) => {
      const { orderId, saved, actor } = await mine(request);
      const body = parseWith(AiOrderCancelRequestSchema, request.body, 'body');
      const snapshot = await orders().integrationChange(
        orderId,
        body.expectedRevision,
        actor,
        () => [{ type: 'OrderCancelled', reason: `${AI_CANCEL_PREFIX}${body.reason}` }],
        commandContext(request),
      );
      return answer(snapshot, saved.externalOrderId);
    },
  );

  // Staff checking an AI order see who called (M7-T05); private, so CUSTOMER_VIEW.
  app.get(
    '/orders/:orderId/ai-request',
    { config: { auth: { permission: 'CUSTOMER_VIEW' } } },
    async (request): Promise<AiOrderRequestView> => {
      const { orderId } = parseWith(ParamsSchema, request.params, 'params');
      const saved = await requestStore().byOrderId(app.locationId, orderId);
      if (saved === undefined) throw ApiError.notFound('AI order');
      const attached = (await orders().get(orderId))?.customer;
      const { matches } = attached
        ? { matches: [] }
        : await callerMatch({
            ...(saved.callerName === null ? {} : { name: saved.callerName }),
            ...(saved.callerPhone === null ? {} : { phone: saved.callerPhone }),
          });
      return {
        externalOrderId: saved.externalOrderId,
        callerName: saved.callerName,
        callerPhone: saved.callerPhone,
        ...(saved.callerAddress ? { deliveryAddress: saved.callerAddress } : {}),
        ...(typeof saved.quotedTotalCents === 'number'
          ? { quotedTotalCents: saved.quotedTotalCents }
          : {}),
        customerMatch: attached
          ? { status: 'ATTACHED', names: [attached.name] }
          : {
              status: matches.length === 0 ? 'NONE' : matches.length === 1 ? 'POSSIBLE' : 'SEVERAL',
              names: matches.map((m) => m.name),
            },
      };
    },
  );
  done();
};

function canonicalPhone(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  try {
    return normalizeCustomerPhone(raw);
  } catch {
    return raw;
  }
}
