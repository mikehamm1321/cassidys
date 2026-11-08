import type { FastifyPluginCallback } from 'fastify';
import { ManagerOverrideRequestSchema, PinLoginRequestSchema } from '@cassidys/contracts';
import { bearer, requireDevice, requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/** Staff sessions (BLUEPRINT §11.2; M3-T02). */
export const authRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = (): NonNullable<typeof app.auth> => {
    if (app.auth === undefined) {
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Staff sign-in needs the hub database', {
        retryable: true,
      });
    }
    return app.auth;
  };

  /** Names for the terminal's staff picker; needs a paired device, not a session. */
  app.get('/auth/employees', { config: { auth: { mode: 'device' } } }, async () => ({
    employees: await service().employeesForPicker(),
  }));

  app.post('/auth/pin', { config: { auth: { mode: 'device' } } }, async (request, reply) => {
    const body = parseWith(PinLoginRequestSchema, request.body, 'body');
    const result = await service().login(requireDevice(request), body);
    await app.orders?.openKitchenDay({
      deviceId: result.session.deviceId,
      employeeId: result.session.employee.id,
    });
    return reply.status(201).send(result);
  });

  app.get('/auth/session', { config: { auth: {} } }, (request) => requireStaff(request));

  app.post('/auth/logout', { config: { auth: {} } }, async (request, reply) => {
    await service().logout(requireStaff(request));
    return reply.status(204).send();
  });

  /**
   * Ticket for GET /v1/ws (BLUEPRINT §11.3). Needs a paired device; a signed-in
   * employee is attached when the bearer token is present (terminals), and a
   * kitchen display can connect with the device alone.
   */
  app.post('/auth/ws-ticket', { config: { auth: { mode: 'device' } } }, async (request, reply) => {
    const device = requireDevice(request);
    const token = bearer(request);
    const staff = token === undefined ? undefined : await service().authenticate(token);
    const { ticket, expiresAt } = service().issueWsTicket(device, staff);
    return reply.status(201).send({
      ticket,
      expiresAt: expiresAt.toISOString(),
      path: `/v1/ws?ticket=${encodeURIComponent(ticket)}`,
    });
  });

  /** Manager override: a second PIN approves one action; logged with the reason. */
  app.post('/auth/override', { config: { auth: {} } }, async (request, reply) => {
    const body = parseWith(ManagerOverrideRequestSchema, request.body, 'body');
    const result = await service().override(requireStaff(request), body, request.id);
    return reply.status(201).send(result);
  });

  done();
};
