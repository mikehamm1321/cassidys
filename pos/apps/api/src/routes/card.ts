import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CardCheckoutRetryRequestSchema,
  CardCheckoutStartRequestSchema,
  CARD_ATTENTION_LIMIT,
  type CardAttention,
  type CardAttentionItem,
  type CardCheckResult,
  type CheckoutStatus,
  type ReaderReleaseResult,
} from '@cassidys/contracts';
import {
  CheckoutRecoveryError,
  PaymentAttemptError,
  PaymentAttemptStore,
} from '@cassidys/database';
import { requireStaff } from '../auth';
import { attentionReason, mapLimited, sortAttention } from '../payments/attention';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';

/**
 * Card checkout at the counter (M6-T05a). The hub prices and reserves; the terminal
 * only names the order, the revision it saw and its own attempt id (local-first: a
 * lost reply retried with the same id and Idempotency-Key reuses the attempt). The
 * amount is the order's balance due, computed here. Card data never passes through
 * these routes: the reader and Stripe handle it.
 *
 * Every write needs CARD_COLLECT plus the current session; background recovery
 * continues on the saved intent. A step answer is followed by the durable status, so
 * the screen always renders the same shape.
 */
/** Ids are lowercase everywhere (keys, backoff map), whatever case the terminal sends. */
const lowerUuid = z.uuid().transform((v) => v.toLowerCase());
const ParamsSchema = z.object({ id: lowerUuid });
const OrderParamsSchema = z.object({ orderId: lowerUuid });
/** Card statuses read in parallel for the manager list (each is about 12 small queries). */
const ATTENTION_CONCURRENCY = 4;

export const cardRoutes: FastifyPluginCallback = (app, _options, done) => {
  const cards = () => {
    if (app.cards === undefined)
      throw new ApiError(503, 'CARD_PAYMENTS_OFF', 'Card payments are not set up on this hub');
    return app.cards;
  };
  const context = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    // A fixed-length digest: header keys may be up to 128 characters, reservation keys too.
    const raw = `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`;
    return {
      key: `card:${createHash('sha256').update(raw).digest('hex')}`,
      actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
      canCollect: staff.permissions.includes('CARD_COLLECT'),
    };
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      // Input the schemas refused is the caller's mistake, never a reason to retry.
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The card payment request is not valid');
      // A database configured without READ COMMITTED is the hub's fault: retryable 503.
      if (error instanceof PaymentAttemptError && error.kind === 'ISOLATION_REQUIRED')
        throw ApiError.unavailable('Card checkout is misconfigured on the hub; ask a manager');
      if (error instanceof PaymentAttemptError || error instanceof CheckoutRecoveryError) {
        const status =
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409;
        throw new ApiError(status, `CARD_${error.kind}`, CARD_MESSAGES[error.kind] ?? error.kind);
      }
      // Provider and SQL details never reach the terminal; the saved attempt recovers.
      throw ApiError.unavailable(
        'Card checkout is temporarily unavailable; the hub keeps retrying',
      );
    }
  };
  const status = (id: string): Promise<CheckoutStatus> =>
    cards().gateway.status(app.locationId, id);
  const idempotency = {
    scope: (request: FastifyRequest) => {
      const staff = requireStaff(request);
      return `card:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
    },
  };

  app.post(
    '/card-checkouts',
    { config: { auth: { permission: 'CARD_COLLECT' }, idempotency } },
    (request, reply) => {
      const body = parseWith(CardCheckoutStartRequestSchema, request.body, 'body');
      return safe(async () => {
        const { binding, gateway } = cards();
        if (!app.db) throw ApiError.unavailable('Card checkout needs the hub database');
        const attempts = new PaymentAttemptStore(app.db, app.clock, app.idGen);
        // This terminal's attempt already exists (a lost reply retried, or a double tap):
        // answer it as it stands; never re-check the balance against its own reservation.
        const existing = await attempts.get(app.locationId, body.attemptId);
        if (existing) {
          if (existing.intent.orderId !== body.orderId)
            throw new ApiError(422, 'CARD_KEY_REUSED', CARD_MESSAGES['KEY_REUSED'] ?? 'Reused');
          app.checkoutRecovery?.reset(body.attemptId);
          return reply.status(201).send(await status(body.attemptId));
        }
        const due = await attempts.due(app.locationId, body.orderId);
        if (due.revision !== body.expectedRevision)
          throw new ApiError(409, 'CARD_CONFLICT', 'The order changed; reload it and try again');
        if (due.dueCents <= 0)
          throw new ApiError(409, 'CARD_NOTHING_DUE', 'Nothing is left to pay on this order');
        await gateway.start(
          app.locationId,
          {
            attemptId: body.attemptId,
            orderId: body.orderId,
            expectedRevision: body.expectedRevision,
            baseCents: due.dueCents,
            tipCents: 0,
            currency: 'usd',
            captureMode: 'AUTOMATIC',
            binding,
          },
          context(request),
        );
        app.checkoutRecovery?.reset(body.attemptId);
        return reply.status(201).send(await status(body.attemptId));
      });
    },
  );

  // Managers: card payments that need attention (M6-T10a). Read-only. Exceptions first
  // (they can outlive the recovery set), then the attempts background recovery follows.
  // One unreadable attempt never hides the others: it is counted and logged.
  app.get('/card-attention', { config: { auth: { permission: 'PAYMENT_REVIEW' } } }, () =>
    safe(async (): Promise<CardAttention> => {
      const { gateway } = cards();
      const limit = CARD_ATTENTION_LIMIT;
      const exceptional = await gateway.exceptional(app.locationId, limit + 1);
      const pending = await gateway.pending(app.locationId, limit + 1);
      const ids = [...new Set([...exceptional, ...pending])];
      const shown = ids.slice(0, limit);
      const summaries = await gateway.summaries(app.locationId, shown);
      const now = app.clock.now();
      let unreadable = 0;
      const read = await mapLimited(shown, ATTENTION_CONCURRENCY, async (id) => {
        try {
          const summary = summaries.get(id);
          if (summary === undefined) throw new Error('attempt summary missing');
          const current = await status(id);
          const reason = attentionReason(current, summary.openedAt, now, summary.changedAt);
          if (reason === null) return null;
          const item: CardAttentionItem = {
            reason,
            status: current,
            displayNumber: summary.displayNumber,
            openedAt: summary.openedAt.toISOString(),
          };
          return item;
        } catch (err) {
          unreadable += 1;
          app.log.warn({ err, attemptId: id }, 'card attention: attempt unreadable');
          return null;
        }
      });
      return {
        items: sortAttention(read.filter((i): i is CardAttentionItem => i !== null)),
        truncated: exceptional.length > limit || pending.length > limit || ids.length > limit,
        unreadable,
      };
    }),
  );

  // The header light (M6-T05d): any signed-in staff; cached on the hub.
  app.get('/card-reader', { config: { auth: {} } }, () => cards().readerStatus());

  app.get(
    '/card-checkouts/:id',
    { config: { auth: { permission: 'CARD_COLLECT' } } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      return safe(() => status(id));
    },
  );

  app.get(
    '/orders/:orderId/card-checkouts',
    { config: { auth: { permission: 'CARD_COLLECT' } } },
    (request) => {
      const { orderId } = parseWith(OrderParamsSchema, request.params, 'params');
      return safe(async () => {
        const ids = await cards().gateway.forOrder(app.locationId, orderId);
        return { checkouts: await Promise.all(ids.map((id) => status(id))) };
      });
    },
  );

  app.post(
    '/card-checkouts/:id/retry',
    { config: { auth: { permission: 'CARD_COLLECT' }, idempotency } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      const body = parseWith(CardCheckoutRetryRequestSchema, request.body, 'body');
      return safe(async () => {
        const step = await cards().gateway.retryPresentation(
          app.locationId,
          id,
          context(request),
          body.generation,
        );
        app.checkoutRecovery?.reset(id);
        return { retried: step.retried, status: await status(id) };
      });
    },
  );

  // M6-T10b, managers: ask Stripe about this payment now and act on its answer (book a
  // capture, release a cancellation), also when the hub's own receipts conflict. Evidence
  // only: nothing is marked paid or cancelled by hand. Audited (CARD_PAYMENT_CHECKED).
  app.post(
    '/card-checkouts/:id/reconcile',
    { config: { auth: { permission: 'PAYMENT_REVIEW' }, idempotency } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      return safe(async (): Promise<CardCheckResult> => {
        const staff = requireStaff(request);
        const step = await cards().gateway.reconcile(app.locationId, id, {
          employeeId: staff.employee.id,
          deviceId: staff.deviceId,
          requestId: request.id,
        });
        app.checkoutRecovery?.reset(id);
        return { provider: step.provider, status: await status(id) };
      });
    },
  );

  // M6-T10b, managers: release a reader this payment still holds. Only on fresh proof (the
  // payment final, the reader idle now, no reader cancel that could still land). The first
  // call stops a reader cancel that never got an answer and says when to ask again; both
  // the stop and the release are audited.
  app.post(
    '/card-checkouts/:id/release-reader',
    { config: { auth: { permission: 'PAYMENT_REVIEW' }, idempotency } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      return safe(async (): Promise<ReaderReleaseResult> => {
        const staff = requireStaff(request);
        const outcome = await cards().gateway.releaseReader(
          app.locationId,
          id,
          { employeeId: staff.employee.id, deviceId: staff.deviceId },
          request.id,
        );
        app.checkoutRecovery?.reset(id);
        return {
          released: outcome.released,
          reason: outcome.reason,
          retryAt: outcome.retryAt ?? null,
          status: await status(id),
        };
      });
    },
  );

  app.post(
    '/card-checkouts/:id/cancel',
    { config: { auth: { permission: 'CARD_COLLECT' }, idempotency } },
    (request) => {
      const { id } = parseWith(ParamsSchema, request.params, 'params');
      return safe(async () => {
        await cards().gateway.cancel(app.locationId, id, context(request));
        app.checkoutRecovery?.reset(id);
        return status(id);
      });
    },
  );

  done();
};

const CARD_MESSAGES: Partial<Record<string, string>> = {
  FORBIDDEN: 'Taking card payments needs the card collection permission',
  NOT_FOUND: 'Card payment not found',
  KEY_REUSED: 'This request was already used for a different payment',
  CONFLICT: 'The order changed; reload it and try again',
  ORDER_UNAVAILABLE: 'This order cannot take a card payment right now',
  AMOUNT_EXCEEDS_DUE: 'That is more than is left to pay',
  NOT_DECLINED: 'The card can be presented again only after a decline',
};
