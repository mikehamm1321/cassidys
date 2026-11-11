import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  CreateEmployeeRequestSchema,
  RoleIdSchema,
  SetPinRequestSchema,
} from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

const ParamsSchema = z.object({ id: z.uuid() });
/** Local to this route (the Staff tab, w9); only the role may be sent. */
const SetRoleBodySchema = z.object({ roleId: RoleIdSchema }).strict();
/** Local to this route (w13): the new name, trimmed, 1 to 60 characters. */
const RenameBodySchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1, 'Enter a name')
      .max(60, 'A name is at most 60 characters'),
  })
  .strict();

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

  app.post('/staff/:id/role', manage, async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const body = parseWith(SetRoleBodySchema, request.body, 'body');
    return service().setRole(requireStaff(request), id, body.roleId);
  });

  app.post('/staff/:id/name', manage, async (request) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const body = parseWith(RenameBodySchema, request.body, 'body');
    return service().rename(requireStaff(request), id, body.displayName);
  });

  // A returning person always gets a new PIN (see AuthService.reactivate).
  app.post('/staff/:id/reactivate', manage, async (request, reply) => {
    const { id } = parseWith(ParamsSchema, request.params, 'params');
    const body = parseWith(SetPinRequestSchema, request.body, 'body');
    await service().reactivate(requireStaff(request), id, body.pin);
    return reply.status(204).send();
  });

  done();
};
