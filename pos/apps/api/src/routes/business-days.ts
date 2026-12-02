import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CloseBusinessDayRequestSchema,
  DailyCloseQuerySchema,
  KeepHeldMoneyRequestSchema,
  SaveTillRequestSchema,
} from '@cassidys/contracts';
import {
  BusinessDayError,
  BusinessDayStore,
  DailyCloseError,
  TillError,
  TillStore,
} from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

export const businessDayRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Daily close needs the hub database');
    return new BusinessDayStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BusinessDayError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `BUSINESS_DAY_${error.kind}`,
          error.message,
          { retryable: error.kind === 'BUSY' },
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
  app.get(
    '/business-days/review',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    (request) => {
      const query = parseWith(DailyCloseQuerySchema, request.query, 'query');
      return safe(() => store().review(app.locationId, query.date));
    },
  );
  app.post(
    '/business-days/close',
    {
      config: {
        auth: { permission: 'DAY_CLOSE' },
        idempotency: {
          retryableCodes: ['BUSINESS_DAY_BUSY'],
          scope: (request: FastifyRequest) => {
            const staff = requireStaff(request);
            if (!staff.permissions.includes('REPORTS_VIEW'))
              throw ApiError.forbidden('Report access is required to close or read a saved close');
            return `close-day:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request, reply) => {
      const body = parseWith(CloseBusinessDayRequestSchema, request.body, 'body'),
        staff = requireStaff(request);
      const result = await safe(() =>
        store().close(app.locationId, body, {
          actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
          canClose:
            staff.permissions.includes('DAY_CLOSE') && staff.permissions.includes('REPORTS_VIEW'),
        }),
      );
      return reply.status(201).send(result);
    },
  );
  // RPT-S4: the day's opening and closing till. The same permissions as closing the day; saved
  // over the version the manager saw, and never once the day is closed.
  app.put(
    '/business-days/till',
    {
      config: {
        auth: { permission: 'DAY_CLOSE' },
        idempotency: {
          scope: (request: FastifyRequest) => {
            const staff = requireStaff(request);
            if (!staff.permissions.includes('REPORTS_VIEW'))
              throw ApiError.forbidden('Report access is required to record the till');
            return `till:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request) => {
      const body = parseWith(SaveTillRequestSchema, request.body, 'body'),
        staff = requireStaff(request);
      if (!app.db) throw ApiError.unavailable('The till needs the hub database');
      try {
        return await new TillStore(app.db, app.clock, app.idGen).save(app.locationId, body, {
          actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
          canSave:
            staff.permissions.includes('DAY_CLOSE') && staff.permissions.includes('REPORTS_VIEW'),
        });
      } catch (error) {
        if (error instanceof TillError)
          throw new ApiError(
            error.kind === 'FORBIDDEN'
              ? 403
              : error.kind === 'NOT_FOUND'
                ? 404
                : error.kind === 'FUTURE_DAY'
                  ? 400
                  : 409,
            `TILL_${error.kind}`,
            error.message,
          );
        throw error;
      }
    },
  );
  // Q-84: "the shop kept this money" on a cancelled order, so it no longer blocks the close.
  // The same permissions as closing the day; the hub also returns the first mark on a repeat.
  app.post(
    '/business-days/held-payments/:orderId/acknowledge',
    {
      config: {
        auth: { permission: 'DAY_CLOSE' },
        idempotency: {
          scope: (request: FastifyRequest) => {
            const staff = requireStaff(request);
            if (!staff.permissions.includes('REPORTS_VIEW'))
              throw ApiError.forbidden('Report access is required to mark money kept');
            return `keep-held:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
          },
        },
      },
    },
    async (request, reply) => {
      const { orderId } = parseWith(z.object({ orderId: z.uuid() }), request.params, 'params');
      const body = parseWith(KeepHeldMoneyRequestSchema, request.body, 'body'),
        staff = requireStaff(request);
      const result = await safe(() =>
        store().keepHeldMoney(app.locationId, orderId, body, {
          actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
          canKeep:
            staff.permissions.includes('DAY_CLOSE') && staff.permissions.includes('REPORTS_VIEW'),
        }),
      );
      return reply.status(201).send(result);
    },
  );
  done();
};
