import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CardRefundRequestSchema,
  type CardRefundRequest,
  type CardRefundStatus,
} from '@cassidys/contracts';
import { CardRefundError } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';
import { canonicalJson } from '../idempotency/hash';

/**
 * Card refunds (M6-T09), Stripe TEST sandbox only. The terminal names the captured payment,
 * the amount and why; everything else comes from the hub's saved payment. Starting one needs
 * CARD_COLLECT (whoever can take a card can ask) and REFUND: a manager's own session, or a
 * manager's PIN approving exactly this refund (the refusal carries the challenge to approve).
 * A refund is money only once Stripe confirms it; until then the amount is held and the
 * hub keeps finishing it in the background on the same saved key.
 */
const lowerUuid = z.uuid().transform((v) => v.toLowerCase());
const ParamsSchema = z.object({ id: lowerUuid });
const OrderParamsSchema = z.object({ orderId: lowerUuid });

const MESSAGES: Record<CardRefundError['kind'], string> = {
  NOT_FOUND: 'Card payment not found',
  KEY_REUSED: 'This request was already used for a different refund',
  NOT_REFUNDABLE: 'This payment cannot be refunded from the POS; use the Stripe Dashboard',
  ORDER_UNAVAILABLE: 'Nothing is left to refund on this order',
  AMOUNT_EXCEEDS_REFUNDABLE: 'That is more than is left to refund on this card',
  APPROVAL_SPENT: 'The manager approval was used or has expired; ask again',
  CONFIGURATION_REQUIRED: 'This hub is not set up for the Stripe account that took this payment',
  RECEIPT_CONFLICT: 'Card refunds are temporarily unavailable',
  ISOLATION_REQUIRED: 'Card refunds are misconfigured on the hub; ask a manager',
};

export const cardRefundRoutes: FastifyPluginCallback = (app, _options, done) => {
  const cards = () => {
    if (app.cards === undefined)
      throw new ApiError(503, 'CARD_PAYMENTS_OFF', 'Card payments are not set up on this hub');
    return app.cards;
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The refund request is not valid');
      if (error instanceof CardRefundError) {
        if (error.kind === 'ISOLATION_REQUIRED' || error.kind === 'RECEIPT_CONFLICT')
          throw ApiError.unavailable(MESSAGES[error.kind]);
        const status =
          error.kind === 'NOT_FOUND'
            ? 404
            : error.kind === 'KEY_REUSED'
              ? 422
              : error.kind === 'APPROVAL_SPENT'
                ? 403
                : 409;
        throw new ApiError(status, `REFUND_${error.kind}`, MESSAGES[error.kind]);
      }
      // Provider and SQL details never reach the terminal. Whether the refund was saved is
      // not known here: the terminal asks for it by its id (a saved one finishes by itself).
      throw ApiError.unavailable('Card refunds are temporarily unavailable');
    }
  };
  const idempotency = {
    scope: (request: FastifyRequest) => {
      const staff = requireStaff(request);
      return `card-refund:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
    },
  };

  /**
   * REFUND held by the session, or a manager approval for exactly this refund (the same
   * challenge rule as order changes: only from the session that asked, spent with the refund).
   */
  const authority = (request: FastifyRequest, body: CardRefundRequest) => {
    const staff = requireStaff(request);
    const raw = `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`;
    const base = {
      actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
      key: `refund:${createHash('sha256').update(raw).digest('hex')}`,
    };
    if (staff.permissions.includes('REFUND')) return base;
    const challenge = createHash('sha256')
      .update(
        canonicalJson({
          permission: 'REFUND',
          change: {
            refundId: body.refundId,
            paymentId: body.paymentId,
            amountCents: body.amountCents,
            reason: body.reason,
            note: body.note ?? null,
          },
        }),
      )
      .digest('hex');
    if (body.overrideId !== undefined)
      return {
        ...base,
        approval: { overrideId: body.overrideId, sessionId: staff.sessionId, challenge },
      };
    throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this refund', {
      details: { permission: 'REFUND', overridable: true, challenge },
    });
  };

  app.post(
    '/card-refunds',
    { config: { auth: { permission: 'CARD_COLLECT' }, idempotency } },
    (request, reply) => {
      const body = parseWith(CardRefundRequestSchema, request.body, 'body');
      return safe(async () => {
        const refunds = cards().refunds;
        const who = authority(request, body);
        const status = await refunds.request(app.locationId, body, who);
        app.refundRecovery?.reset(status.refundId);
        return reply.status(201).send(status);
      });
    },
  );

  app.get('/card-refunds/:id', { config: { auth: { permission: 'CARD_COLLECT' } } }, (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    return safe(async (): Promise<CardRefundStatus> => {
      const status = await cards().refunds.status(app.locationId, id);
      if (status === null) throw new ApiError(404, 'REFUND_NOT_FOUND', MESSAGES.NOT_FOUND);
      return status;
    });
  });

  // What the refund sheet shows: each card payment on the order, what is left, its refunds.
  app.get(
    '/orders/:orderId/card-refunds',
    { config: { auth: { permission: 'CARD_COLLECT' } } },
    (request) => {
      const { orderId } = parseWith(OrderParamsSchema, request.params, 'params');
      return safe(() => cards().refunds.forOrder(app.locationId, orderId));
    },
  );

  // M6-T10b, managers: take this refund's next step now instead of waiting for the
  // background pass (send it under its saved key, read it at Stripe, or record a Stripe
  // answer the books do not show yet). The same saved command: it cannot refund twice.
  app.post(
    '/card-refunds/:id/reconcile',
    { config: { auth: { permission: 'PAYMENT_REVIEW' }, idempotency } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      return safe(async (): Promise<CardRefundStatus> => {
        const refunds = cards().refunds;
        if ((await refunds.status(app.locationId, id)) === null)
          throw new ApiError(404, 'REFUND_NOT_FOUND', MESSAGES.NOT_FOUND);
        await refunds.advance(app.locationId, id);
        app.refundRecovery?.reset(id);
        const status = await refunds.status(app.locationId, id);
        if (status === null) throw new ApiError(404, 'REFUND_NOT_FOUND', MESSAGES.NOT_FOUND);
        return status;
      });
    },
  );

  // Managers: refunds still waiting on Stripe, and those that failed in the last day.
  app.get('/card-refund-attention', { config: { auth: { permission: 'PAYMENT_REVIEW' } } }, () =>
    safe(async () => ({ refunds: await cards().refunds.attention(app.locationId) })),
  );

  done();
};
