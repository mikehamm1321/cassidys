import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  RecordTenderRequestSchema,
  UndoTenderRequestSchema,
  CorrectTenderRequestSchema,
  RefundTenderRequestSchema,
  type OrderTenders,
  type RecordedTenderResult,
  type UndoTenderRequest,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import {
  TenderError,
  TenderStore,
  TenderCorrectionError,
  TenderRefundError,
  TenderRefundStore,
  TenderCorrectionStore,
} from '@cassidys/database';
import { ReceiptPrintError, ReceiptPrintStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';
import { canonicalJson } from '../idempotency/hash';

/**
 * M6-T06 (ADR-0014): staff record how an order was paid, Cash at the counter or Credit on
 * the shop's own card terminal. The hub charges nothing; it records the payment once, with
 * who pressed the button, and the order becomes paid. Needs no internet and no card setup.
 * M6-T06b: a recorded payment can be undone in full by a manager, or with a manager's PIN.
 */
export const tenderRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Recording a payment needs the hub database');
    return new TenderStore(app.db, app.clock, app.idGen);
  };
  const idempotency = {
    scope: (request: FastifyRequest) => {
      const staff = requireStaff(request);
      return `tender:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
    },
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The payment request is not valid');
      if (error instanceof TenderError)
        throw new ApiError(
          error.kind === 'FORBIDDEN' || error.kind === 'APPROVAL_SPENT'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `TENDER_${error.kind}`,
          error.message,
        );
      // SQL details never reach the terminal. Nothing was recorded: the write is one
      // transaction, and the same press can be sent again safely.
      throw ApiError.unavailable(
        'The payment could not be recorded just now; nothing was saved. Try again.',
      );
    }
  };
  const identity = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return {
      actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
      key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
      canRecord: staff.permissions.includes('PAYMENT_RECORD'),
      drawerOnCredit: app.config.DRAWER_OPENS_ON_CREDIT === 'on',
    };
  };

  app.post(
    '/tenders',
    { config: { auth: { permission: 'PAYMENT_RECORD' }, idempotency } },
    (request, reply) => {
      const body = parseWith(RecordTenderRequestSchema, request.body, 'body');
      return safe(async (): Promise<RecordedTenderResult> => {
        const saved = await store().record(app.locationId, body, identity(request));
        void reply.status(201);
        // The payment is recorded: from here nothing may fail it. With auto-print on, the
        // payment that settles the order also queues its receipt, once per payment (the key
        // is the payment's id, so a repeat of this request never prints a second one).
        if (app.config.RECEIPT_AUTO_PRINT === 'on' && saved.remainingCents === 0 && app.db) {
          const staff = requireStaff(request);
          try {
            await new ReceiptPrintStore(app.db, app.clock, app.idGen).request({
              locationId: app.locationId,
              orderId: saved.orderId,
              key: `auto:${saved.paymentId}`,
              copy: false,
              actor: { deviceId: staff.deviceId, employeeId: staff.employee.id },
            });
          } catch (error) {
            // No receipt printer on this terminal, or the queue is busy: staff can press
            // Receipt. Only the kind of failure is logged, never the order.
            request.log.warn(
              { reason: error instanceof ReceiptPrintError ? error.kind : 'ERROR' },
              'receipt was not auto-printed',
            );
          }
        }
        return saved;
      });
    },
  );

  /**
   * REFUND held by the session, or a manager approval for exactly this undo (the same
   * challenge rule as order changes and card refunds: only from the session that asked,
   * spent with the undo).
   */
  const undoAuthority = (request: FastifyRequest, body: UndoTenderRequest) => {
    const staff = requireStaff(request);
    const base = identity(request);
    if (staff.permissions.includes('REFUND')) return { ...base, canRefund: true };
    const challenge = createHash('sha256')
      .update(
        canonicalJson({
          permission: 'REFUND',
          change: {
            undoPayment: body.paymentId,
            orderId: body.orderId,
            reason: body.reason,
            note: body.note ?? null,
          },
        }),
      )
      .digest('hex');
    if (body.overrideId !== undefined)
      return {
        ...base,
        canRefund: false,
        approval: { overrideId: body.overrideId, sessionId: staff.sessionId, challenge },
      };
    throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve undoing a payment', {
      details: { permission: 'REFUND', overridable: true, challenge },
    });
  };

  app.post(
    '/tenders/undo',
    { config: { auth: { permission: 'PAYMENT_RECORD' }, idempotency } },
    (request, reply) => {
      const body = parseWith(UndoTenderRequestSchema, request.body, 'body');
      return safe(async (): Promise<UndoneTenderResult> => {
        const undone = await store().undo(app.locationId, body, undoAuthority(request, body));
        void reply.status(201);
        return undone;
      });
    },
  );

  app.post(
    '/tenders/correct',
    { config: { auth: { permission: 'REFUND' }, idempotency } },
    async (request, reply) => {
      const body = parseWith(CorrectTenderRequestSchema, request.body, 'body');
      const staff = requireStaff(request),
        base = identity(request);
      if (!app.db) throw ApiError.unavailable('Correcting a record needs the hub database');
      try {
        const result = await new TenderCorrectionStore(app.db, app.clock, app.idGen).correct(
          app.locationId,
          body,
          {
            actor: base.actor,
            key: base.key,
            canCorrect: base.canRecord && staff.permissions.includes('REFUND'),
          },
        );
        return await reply.status(201).send(result);
      } catch (error) {
        rethrowClosedBusinessDay(error);
        if (error instanceof TenderCorrectionError)
          throw new ApiError(
            error.kind === 'FORBIDDEN'
              ? 403
              : error.kind === 'NOT_FOUND'
                ? 404
                : error.kind === 'KEY_REUSED'
                  ? 422
                  : 409,
            `TENDER_CORRECTION_${error.kind}`,
            error.message,
          );
        throw ApiError.unavailable(
          'The hub could not confirm this correction. Retry the same request or refresh the payment record.',
        );
      }
    },
  );

  /**
   * M6-T06c: a manager records money given back on a completed order (a complaint, a part
   * refund). Recorded only: the cash comes out of the register or the card is refunded on
   * the card terminal. The sale and its payment stay as they were.
   */
  app.post(
    '/tenders/refund',
    { config: { auth: { permission: 'REFUND' }, idempotency } },
    async (request, reply) => {
      const body = parseWith(RefundTenderRequestSchema, request.body, 'body');
      const staff = requireStaff(request),
        base = identity(request);
      if (!app.db) throw ApiError.unavailable('Recording a refund needs the hub database');
      try {
        const result = await new TenderRefundStore(app.db, app.clock, app.idGen).refund(
          app.locationId,
          body,
          {
            actor: base.actor,
            key: base.key,
            canRefund: base.canRecord && staff.permissions.includes('REFUND'),
          },
        );
        return await reply.status(201).send(result);
      } catch (error) {
        rethrowClosedBusinessDay(error);
        if (error instanceof TenderRefundError)
          throw new ApiError(
            error.kind === 'FORBIDDEN'
              ? 403
              : error.kind === 'NOT_FOUND'
                ? 404
                : error.kind === 'KEY_REUSED'
                  ? 422
                  : 409,
            `TENDER_REFUND_${error.kind}`,
            error.message,
          );
        throw ApiError.unavailable(
          'The hub could not confirm this refund. Retry the same request or refresh the payment record.',
        );
      }
    },
  );

  // What was recorded on one order, for the payment sheet. No customer or card details.
  app.get(
    '/orders/:id/tenders',
    { config: { auth: { permission: 'PAYMENT_RECORD' } } },
    (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      return safe(async (): Promise<OrderTenders> => {
        const list = await store().forOrder(app.locationId, id.toLowerCase());
        if (list === null) throw new ApiError(404, 'TENDER_NOT_FOUND', 'Order not found');
        return list;
      });
    },
  );
  done();
};
