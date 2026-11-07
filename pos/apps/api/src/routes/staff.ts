import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { CreateEmployeeRequestSchema, SetPinRequestSchema } from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

const ParamsSchema = z.object({ id: z.uuid() });

/** Employee management (owner only by default; M3-T02). */
export const staffRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = (): NonNullable<typeof app.auth> => {
    if (app.auth === undefined) {
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Staff management needs the hub database', {
        retryable: true,
      });
    }
    return app.auth;
  };
  const manage = { config: { auth: { permission: 'STAFF_MANAGE' as const } } };

  app.get('/staff', manage, async () => ({ employees: await service().listEmployees() }));

  app.post('/staff', manage, async (request, reply) => {
    const body = parseWith(CreateEmployeeRequestSchema, request.body, 'body');
    const employee = await service().createEmployee(requireStaff(request), body);
    return reply.status(201).send(employee);
  });

  app.post('/staff/:id/pin', manage, async (request, reply) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const body = parseWith(SetPinRequestSchema, request.body, 'body');
    await service().setPin(requireStaff(request), id, body.pin);
    return reply.status(204).send();
  });

  app.post('/staff/:id/deactivate', manage, async (request, reply) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    await service().deactivate(requireStaff(request), id);
    return reply.status(204).send();
  });

  done();
};
