import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { CallerPresentationSchema, IncomingCallInputSchema } from '@cassidys/contracts';
import { CallerIdConflictError, CallerIdStore, CallerIdTimeError } from '@cassidys/database';
import { normalizeCustomerPhone } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

const SimulatorInput = IncomingCallInputSchema.extend({
  caller: z.union([
    z.object({ kind: z.literal('NUMBER'), phone: z.string().trim().min(1).max(100) }).strict(),
    CallerPresentationSchema,
  ]),
});
export const callerIdRoutes: FastifyPluginCallback<{ simulator: boolean }> = (
  app,
  options,
  done,
) => {
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Incoming calls need the hub database');
    return new CallerIdStore(app.db, app.clock, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof CallerIdConflictError)
        throw ApiError.conflict('CALL_ID_REUSED', error.message);
      if (error instanceof CallerIdTimeError)
        throw ApiError.badRequest('CALL_TIME_INVALID', error.message);
      // Database diagnostics may contain the caller's phone. Keep them out of logs/responses.
      throw ApiError.unavailable('Incoming calls are temporarily unavailable');
    }
  };
  app.get('/calls/recent', { config: { auth: { permission: 'CUSTOMER_VIEW' } } }, () =>
    safe(() => store().recent(app.locationId)),
  );
  app.get('/calls/:id', { config: { auth: { permission: 'CUSTOMER_VIEW' } } }, async (request) => {
    const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
    return safe(async () => {
      const inbox = store();
      const call = await inbox.get(app.locationId, id);
      if (!call) throw new ApiError(404, 'CALL_NOT_FOUND', 'Call not found');
      return { call, matches: await inbox.matches(call) };
    });
  });
  if (options.simulator)
    app.post(
      '/integrations/caller-id',
      {
        config: {
          auth: { permission: 'DEVICE_REGISTER' },
          idempotency: {
            scope: (request) => {
              const staff = requireStaff(request);
              // This runs before a cached response can be returned, including after role changes.
              if (!staff.permissions.includes('CUSTOMER_VIEW'))
                throw new ApiError(403, 'PERMISSION_DENIED', 'Customer access is required');
              return `calls:${app.locationId}:${staff.deviceId}:${staff.employee.id}`;
            },
          },
        },
      },
      async (request, reply) => {
        const input = parseWith(SimulatorInput, request.body, 'body');
        if (input.caller.kind === 'NUMBER') {
          try {
            input.caller.phone = normalizeCustomerPhone(input.caller.phone);
          } catch {
            throw ApiError.badRequest(
              'CALL_PHONE_INVALID',
              'Enter a complete phone number with country or area code',
            );
          }
        }
        const canonical = parseWith(IncomingCallInputSchema, input, 'body');
        const staff = requireStaff(request);
        const call = await safe(() =>
          store().receive(app.locationId, canonical, {
            deviceId: staff.deviceId,
            employeeId: staff.employee.id,
          }),
        );
        return reply.status(201).send(call);
      },
    );
  done();
};
