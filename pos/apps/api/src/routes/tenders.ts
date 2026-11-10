import type { FastifyPluginCallback } from 'fastify';
import { ZodError } from 'zod';
import { RecordTenderRequestSchema, type RecordedTenderResult } from '@cassidys/contracts';
import { TenderError, TenderStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M6-T06 (ADR-0014): staff record how an order was paid, Cash at the counter or Credit on
 * the shop's own card terminal. The hub charges nothing; it records the payment once, with
 * who pressed the button, and the order becomes paid. Needs no internet and no card setup.
 */
export const tenderRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Recording a payment needs the hub database');
    return new TenderStore(app.db, app.clock, app.idGen);
  };
  app.post(
    '/tenders',
    {
      config: {
        auth: { permission: 'PAYMENT_RECORD' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `tender:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request, reply): Promise<RecordedTenderResult> => {
      const body = parseWith(RecordTenderRequestSchema, request.body, 'body');
      const staff = requireStaff(request);
      try {
        const saved = await store().record(app.locationId, body, {
          actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
          canRecord: staff.permissions.includes('PAYMENT_RECORD'),
        });
        void reply.status(201);
        return saved;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (error instanceof ZodError)
          throw new ApiError(400, 'VALIDATION_FAILED', 'The payment request is not valid');
        if (error instanceof TenderError)
          throw new ApiError(
            error.kind === 'FORBIDDEN'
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
    },
  );
  done();
};
