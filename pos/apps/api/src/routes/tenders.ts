import { createHash } from 'node:crypto';
import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CompleteTicketRequestSchema,
  type CompletedTicketResult,
  RecordCustomerCreditRequestSchema,
  RecordTenderRequestSchema,
  UndoTenderRequestSchema,
  CorrectTenderRequestSchema,
  RefundTenderRequestSchema,
  type OrderTenders,
  type RecordedCustomerCreditResult,
  type RecordedTenderResult,
  type UndoTenderRequest,
  type UndoneTenderResult,
} from '@cassidys/contracts';
import {
  CreditPaymentError,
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

/** ADR-0019: why an order cannot be paid with customer credit, as the terminal is told. */
const CREDIT_REFUSALS: Record<CreditPaymentError['kind'], [number, string]> = {
  SHORT: [409, 'CUSTOMER_CREDIT_SHORT'],
  NEEDS_CUSTOMER: [422, 'CUSTOMER_CREDIT_NEEDS_CUSTOMER'],
  OTHER_CUSTOMER: [409, 'CUSTOMER_CREDIT_IN_USE'],
};

/**
 * M6-T06 (ADR-0014): staff record how an order was paid, Cash at the counter or Credit on
 * the shop's own card terminal. The hub charges nothing; it records the payment once, with
 * who pressed the button, and the order becomes paid. Needs no internet and no card setup.
 * M6-T06b: a recorded payment can be undone in full by a manager, or with a manager's PIN.
 * ADR-0019: the credit on a customer's file pays for an order, with a manager's PIN every time.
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
      if (error instanceof CreditPaymentError) {
        const [status, code] = CREDIT_REFUSALS[error.kind];
        throw new ApiError(
          status,
          code,
          error.message,
          error.kind === 'SHORT' ? { details: { balanceCents: error.balanceCents ?? 0 } } : {},
        );
      }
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

  /**
   * The payment is recorded: from here nothing may fail it. With auto-print on (the default,
   * note 13), the payment that settles the order also queues its receipt, once per order: the
   * key is the order's, so a repeated request, or a payment undone and made again, never
   * prints a second one by itself (Receipt prints any copy wanted).
   */
  const autoPrintReceipt = async (
    request: FastifyRequest,
    saved: { orderId: string; remainingCents: number },
  ): Promise<void> => {
    if (app.config.RECEIPT_AUTO_PRINT === 'on' && saved.remainingCents === 0 && app.db) {
      const staff = requireStaff(request);
      try {
        await new ReceiptPrintStore(app.db, app.clock, app.idGen).request({
          locationId: app.locationId,
          orderId: saved.orderId,
          key: 'auto',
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
  };

  app.post(
    '/tenders',
    { config: { auth: { permission: 'PAYMENT_RECORD' }, idempotency } },
    (request, reply) => {
      const body = parseWith(RecordTenderRequestSchema, request.body, 'body');
      return safe(async (): Promise<RecordedTenderResult> => {
        const saved = await store().record(app.locationId, body, identity(request));
        void reply.status(201);
        await autoPrintReceipt(request, saved);
        return saved;
      });
    },
  );

  /**
   * Note 12 (owner, 2026-11-25): "complete ticket - cash/credit, amount, done then the ticket
   * prints." A pickup or dine-in order the kitchen has: the payment (when named) and the
   * order completed, in one transaction. No manager: whoever may record a payment. The
   * receipt prints as for any payment that settles the order (once per order).
   */
  app.post(
    '/tenders/complete-ticket',
    { config: { auth: { permission: 'PAYMENT_RECORD' }, idempotency } },
    (request, reply) => {
      const body = parseWith(CompleteTicketRequestSchema, request.body, 'body');
      return safe(async (): Promise<CompletedTicketResult> => {
        const saved = await store().completeTicket(app.locationId, body, identity(request));
        void reply.status(201);
        if (saved.payment !== undefined) await autoPrintReceipt(request, saved.payment);
        return saved;
      });
    },
  );

  /**
   * ADR-0019 (owner, 2026-11-24): pay an order, in part or in full, with the credit on its
   * customer's file. Recorded like Cash and Credit; no cash moves and no drawer opens.
   *
   * A manager's PIN every time, whoever is signed in: holding CUSTOMER_CREDIT skips nothing,
   * because the approval names the manager and the exact amount, which a shared signed-in
   * terminal does not. Without `overrideId` the answer is 403 PERMISSION_DENIED with the
   * challenge to approve, and only after every other check has passed (read-only), so nobody
   * is asked to approve what would be refused. With it, the payment makes every check again
   * under its locks and spends the approval in the same transaction: this shop, this
   * permission, this session, exactly this order, revision, amount and balance.
   */
  app.post(
    '/tenders/customer-credit',
    { config: { auth: { permission: 'PAYMENT_RECORD' }, idempotency } },
    (request, reply) => {
      const body = parseWith(RecordCustomerCreditRequestSchema, request.body, 'body');
      return safe(async (): Promise<RecordedCustomerCreditResult> => {
        const staff = requireStaff(request);
        const base = identity(request);
        const tenders = store();
        const challenge = createHash('sha256')
          .update(
            canonicalJson({
              permission: 'CUSTOMER_CREDIT',
              change: {
                action: 'PAY',
                orderId: body.orderId,
                expectedRevision: body.expectedRevision,
                amountCents: body.amountCents,
                dueCents: body.dueCents,
              },
            }),
          )
          .digest('hex');
        let saved: RecordedCustomerCreditResult;
        if (body.overrideId === undefined) {
          const checked = await tenders.customerCreditCheck(app.locationId, body, base);
          if (!('recorded' in checked))
            throw new ApiError(
              403,
              'PERMISSION_DENIED',
              'A manager needs to approve paying with customer credit',
              { details: { permission: 'CUSTOMER_CREDIT', overridable: true, challenge } },
            );
          // This very press was already recorded (its reply was lost): the saved answer.
          saved = checked.recorded;
        } else {
          saved = await tenders.recordCustomerCredit(app.locationId, body, {
            ...base,
            approval: { overrideId: body.overrideId, sessionId: staff.sessionId, challenge },
          });
        }
        void reply.status(201);
        await autoPrintReceipt(request, saved);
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
