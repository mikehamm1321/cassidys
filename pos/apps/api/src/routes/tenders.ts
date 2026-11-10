import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  RecordTenderRequestSchema,
  UndoTenderRequestSchema,
  type OrderTenders,
  type RecordedTenderResult,
  type UndoTenderRequest,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import { TenderError, TenderStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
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
