import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import {
  EnterSettlementRequestSchema,
  ImportSettlementRequestSchema,
  SettlementDateParamsSchema,
  SettlementRangeQuerySchema,
} from '@cassidys/contracts';
import { DailyCloseError, SettlementError, SettlementStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * M6-T13: card settlement reconciliation. Reading needs what reading the daily close needs
 * (REPORTS_VIEW); entering or importing needs what closing the day needs (DAY_CLOSE, plus
 * REPORTS_VIEW, as the close does). Read-only against payments, refunds and the ledger.
 */
export const settlementRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Card settlement needs the hub database');
    return new SettlementStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof ZodError)
        throw new ApiError(400, 'VALIDATION_FAILED', 'The settlement entry is not valid');
      if (error instanceof SettlementError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : error.kind === 'STALE_REVISION'
                  ? 409
                  : 400,
          `SETTLEMENT_${error.kind}`,
          error.message,
          error.line === undefined ? {} : { details: { line: error.line } },
        );
      if (error instanceof DailyCloseError)
        throw new ApiError(
          error.kind === 'FUTURE_DAY' ? 400 : 404,
          `DAILY_CLOSE_${error.kind}`,
          error.message,
        );
      throw error;
    }
  };
  const idempotency = {
    scope: (request: FastifyRequest) => {
      const staff = requireStaff(request);
      if (!staff.permissions.includes('REPORTS_VIEW'))
        throw ApiError.forbidden('Report access is required to enter card settlements');
      return `settlement:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
    },
  };
  const context = (request: FastifyRequest) => {
    const staff = requireStaff(request);
    return {
      actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
      key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
      canEnter:
        staff.permissions.includes('DAY_CLOSE') && staff.permissions.includes('REPORTS_VIEW'),
    };
  };

  app.get('/settlements', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) => {
    const query = parseWith(SettlementRangeQuerySchema, request.query, 'query');
    return safe(() => store().range(app.locationId, query));
  });
  app.get('/settlements/:date', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) => {
    const { date } = parseWith(SettlementDateParamsSchema, request.params, 'params');
    return safe(() => store().day(app.locationId, date));
  });
  app.post(
    '/settlements/:date',
    { config: { auth: { permission: 'DAY_CLOSE' }, idempotency } },
    async (request, reply) => {
      const { date } = parseWith(SettlementDateParamsSchema, request.params, 'params');
      const body = parseWith(EnterSettlementRequestSchema, request.body, 'body');
      const day = await safe(() => store().enter(app.locationId, date, body, context(request)));
      return reply.status(201).send(day);
    },
  );
  app.post(
    '/settlements/:date/import',
    { config: { auth: { permission: 'DAY_CLOSE' }, idempotency } },
    async (request, reply) => {
      const { date } = parseWith(SettlementDateParamsSchema, request.params, 'params');
      const body = parseWith(ImportSettlementRequestSchema, request.body, 'body');
      const day = await safe(() =>
        store().importFile(app.locationId, date, body, context(request)),
      );
      return reply.status(201).send(day);
    },
  );
  done();
};
