import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { CashCommandSchema } from '@cassidys/contracts';
import { CashStore, CashError } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';

export const cashRoutes: FastifyPluginCallback = (app, _options, done) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Cash handling needs the hub database');
    return new CashStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof CashError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `CASH_${error.kind}`,
          error.message,
        );
      // SQL details and payment/employee values are never returned or logged here.
      throw ApiError.unavailable(
        'Cash handling is temporarily unavailable; retry the saved action',
      );
    }
  };
  app.get('/cash/drawers', { config: { auth: { permission: 'CASH_MANAGE' } } }, () =>
    safe(() => store().drawers(app.locationId)),
  );
  app.get('/cash/mine', { config: { auth: { permission: 'CASH_COLLECT' } } }, (request) =>
    safe(
      async () =>
        (await store().view(app.locationId, null, requireStaff(request).employee.id)) ?? null,
    ),
  );
  app.get('/cash/shifts/:id', { config: { auth: { permission: 'CASH_COLLECT' } } }, (request) => {
    const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
    const staff = requireStaff(request);
    return safe(async () => {
      const view = await store().view(
        app.locationId,
        id,
        staff.permissions.includes('CASH_MANAGE') ? undefined : staff.employee.id,
      );
      if (!view) throw new ApiError(404, 'CASH_NOT_FOUND', 'Driver cash shift not found');
      return view;
    });
  });
  app.post(
    '/cash/commands',
    {
      config: {
        auth: { permission: 'CASH_COLLECT' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `cash:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${staff.permissions.includes('CASH_MANAGE')}`;
          },
        },
      },
    },
    (request) => {
      const command = parseWith(CashCommandSchema, request.body, 'body'),
        staff = requireStaff(request);
      return safe(() =>
        store().execute(app.locationId, command, {
          actor: { employeeId: staff.employee.id, deviceId: staff.deviceId },
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
          canManage: staff.permissions.includes('CASH_MANAGE'),
        }),
      );
    },
  );
  done();
};
