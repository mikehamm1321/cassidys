import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { DispatchCommandSchema } from '@cassidys/contracts';
import { DispatchError, DispatchStore, DispatchQueries } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith, rethrowClosedBusinessDay } from '../errors';
import { dispatchPlans, replanQuietly } from './dispatch-plan';

export const dispatchRoutes: FastifyPluginCallback = (app, _options, done) => {
  const database = () => {
    if (!app.db) throw ApiError.unavailable('Dispatch needs the hub database');
    return app.db;
  };
  const reads = () => new DispatchQueries(database(), app.clock);
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      rethrowClosedBusinessDay(error);
      if (error instanceof ApiError) throw error;
      if (error instanceof DispatchError)
        throw new ApiError(
          error.kind === 'FORBIDDEN'
            ? 403
            : error.kind === 'NOT_FOUND'
              ? 404
              : error.kind === 'KEY_REUSED'
                ? 422
                : 409,
          `DISPATCH_${error.kind}`,
          error.message,
        );
      if ((error as { code?: string }).code === '23505')
        throw ApiError.conflict('DISPATCH_CONFLICT', 'Assignment changed; reload the board');
      // SQL diagnostics can contain customer/assignment data. Keep them out of responses and logs.
      throw ApiError.unavailable('Dispatch is temporarily unavailable');
    }
  };
  app.get(
    '/dispatch/board',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request) => {
      const staff = requireStaff(request);
      if (
        !staff.permissions.includes('DELIVERY_RUN_MANAGE') ||
        !staff.permissions.includes('CUSTOMER_VIEW')
      )
        throw new ApiError(
          403,
          'PERMISSION_DENIED',
          'Dispatch management and customer access are required',
        );
      return safe(() => reads().board(app.locationId));
    },
  );
  app.get(
    '/dispatch/mine',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request) =>
      safe(async () => {
        const employeeId = requireStaff(request).employee.id;
        const active = (await reads().mine(app.locationId, employeeId)) ?? null;
        // Automatic assignment: only this driver's own planned run, and only while at the
        // shop. Reading it must never cost the driver the run already on the road.
        const planned = active
          ? { next: null, line: null }
          : await dispatchPlans(app)
              .assignment(app.locationId, employeeId)
              .catch((error: unknown) => {
                app.log.warn(
                  { errorName: error instanceof Error ? error.name : typeof error },
                  'planned run unreadable',
                );
                return { next: null, line: null };
              });
        return { active, ...planned };
      }),
  );
  app.get(
    '/dispatch/runs/:id',
    { config: { auth: { permission: 'DELIVERY_DISPATCH' } } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const staff = requireStaff(request);
      const canReadAll =
        staff.permissions.includes('DELIVERY_RUN_MANAGE') &&
        staff.permissions.includes('CUSTOMER_VIEW');
      return safe(async () => {
        const detail = await reads().get(
          app.locationId,
          id,
          canReadAll ? undefined : staff.employee.id,
        );
        if (!detail) throw new ApiError(404, 'DISPATCH_NOT_FOUND', 'Active delivery run not found');
        return detail;
      });
    },
  );
  app.post(
    '/dispatch/commands',
    {
      config: {
        auth: { permission: 'DELIVERY_DISPATCH' },
        idempotency: {
          scope: (request) => {
            const staff = requireStaff(request);
            return `dispatch:${app.locationId}:${staff.deviceId}:${staff.employee.id}:${staff.permissions.includes('DELIVERY_RUN_MANAGE')}`;
          },
        },
      },
    },
    async (request) => {
      const staff = requireStaff(request),
        command = parseWith(DispatchCommandSchema, request.body, 'body');
      const result = await safe(() =>
        new DispatchStore(database(), app.clock, app.idGen).execute(app.locationId, command, {
          actor: { deviceId: staff.deviceId, employeeId: staff.employee.id },
          key: `${staff.deviceId}:${staff.employee.id}:${String(request.headers['idempotency-key'])}`,
          canManage: staff.permissions.includes('DELIVERY_RUN_MANAGE'),
        }),
      );
      // After the command's own transaction; a planner failure never fails the command.
      await replanQuietly(app);
      return result;
    },
  );
  done();
};
