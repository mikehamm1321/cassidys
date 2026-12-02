import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import {
  AI_CANCEL_PREFIX,
  AiOrderCancelRequestSchema,
  AiOrderCreateRequestSchema,
  AiOrderQuoteRequestSchema,
  AiOrderReviseRequestSchema,
  type AiOrderRequestView,
  type AiOrderResponse,
  type AiStoreStatus,
} from '@cassidys/contracts';
import { clarifyForAgent, price, storeMessage, storeStatus } from '@cassidys/pricing';
import { requireIntegration } from '../auth/plugin';
import { canonicalJson } from '../idempotency/hash';
import { ApiError, parseWith } from '../errors';
import { MinuteLimiter } from '../integration/rate-limit';
import { commandContext } from '../orders/command-context';
import { IDEMPOTENCY_HEADER } from '../idempotency/plugin';
import { cartEvents } from '../orders/ai-diff';
import { aiAnswer, aiOrderTools, createAiOrder, orderNote, pickupOnly } from '../orders/ai-create';
import { z } from 'zod';

/**
 * AI phone order routes (M7-T03b; design in docs/specifications/AI_ORDERS.md). The agent
 * never sends prices: the hub prices with the published menu. An AI order is a priced
 * AI_PHONE draft that waits for a staff tap before the kitchen sees it (Q-41 default),
 * created by the integration key, never by a person. Making the order itself is
 * `createAiOrder` (../orders/ai-create.ts), shared with the relay intake (M7-T13).
 */
const auth = { mode: 'integration', scope: 'ai-orders' } as const;

export { aiOrderId } from '../orders/ai-create';

export const aiOrderRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const {
    orders,
    requestStore,
    when,
    pricingContext,
    explained,
    callerMatch,
    withinItems,
    withinSize,
  } = aiOrderTools(app);
  const answer = aiAnswer;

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
      const s = storeStatus(published.document.hours, at, timeZone, {
        lastOrder: published.document.lastOrder,
      });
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
      const made = await createAiOrder(app, { by: 'key', keyId: who.keyId }, body);
      return reply.status(made.created ? 201 : 200).send(made.response);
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

  /**
   * M7-T13, for the phone agent's dashboard: the key's own order as it stands now (waiting
   * for staff, sent or cancelled, its revision and the hub's quote). Another key's order, a
   * relayed order (no key) or a web order is "not found". Not offered through the ordering
   * service yet.
   */
  app.get(
    '/integrations/ai-orders/:orderId',
    { config: { auth } },
    async (request): Promise<AiOrderResponse> => {
      const { orderId, saved } = await mine(request);
      const snapshot = await orders().get(orderId);
      if (snapshot === undefined) throw ApiError.notFound('Order');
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
