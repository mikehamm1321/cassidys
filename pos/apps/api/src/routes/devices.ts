import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { RegisterDeviceRequestSchema } from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/** Device pairing and management (BLUEPRINT §11.2, §14; M3-T02). */
export const devicesRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = (): NonNullable<typeof app.auth> => {
    if (app.auth === undefined) {
      throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Device pairing needs the hub database', {
        retryable: true,
      });
    }
    return app.auth;
  };

  /** Open on the LAN: the only credential is the single-use pairing code. */
  app.post('/devices/register', async (request, reply) => {
    const body = parseWith(RegisterDeviceRequestSchema, request.body, 'body');
    const result = await service().registerDevice(body, request.id);
    return reply.status(201).send(result);
  });

  app.post(
    '/devices/pairing-codes',
    { config: { auth: { permission: 'DEVICE_REGISTER' } } },
    async (request, reply) => {
      const result = await service().createPairingCode(requireStaff(request));
      return reply.status(201).send(result);
    },
  );

  app.get('/devices', { config: { auth: { permission: 'DEVICE_REGISTER' } } }, async () => ({
    devices: await service().listDevices(),
  }));

  app.post(
    '/devices/:id/revoke',
    { config: { auth: { permission: 'DEVICE_REGISTER' } } },
    async (request, reply) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      await service().revokeDevice(requireStaff(request), id);
      return reply.status(204).send();
    },
  );

  done();
};
