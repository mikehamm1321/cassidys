import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { RegisterDeviceRequestSchema } from '@cassidys/contracts';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { AttemptLimiter } from '../integration/rate-limit';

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

  // Ten tries in ten minutes, then pairing stops for ten minutes (M10-T01): a 6-digit code
  // lives ten minutes, so it cannot be guessed in its lifetime. A pairing that works is
  // given back; tries are counted on arrival, so a burst cannot slip past.
  const pairingTries = new AttemptLimiter(10, 10 * 60_000, 10 * 60_000, () =>
    app.clock.now().getTime(),
  );

  /** Open on the LAN: the only credential is the single-use pairing code. */
  app.post('/devices/register', { config: { public: true } }, async (request, reply) => {
    const body = parseWith(RegisterDeviceRequestSchema, request.body, 'body');
    const wait = pairingTries.take();
    if (wait !== undefined) {
      throw new ApiError(
        429,
        'PAIRING_RATE_LIMITED',
        `Too many wrong pairing codes; try again in ${String(Math.ceil(wait / 60))} minutes`,
        { details: { retryAfterSeconds: wait }, retryable: true },
      );
    }
    try {
      const result = await service().registerDevice(body, request.id);
      pairingTries.giveBack();
      return await reply.status(201).send(result);
    } catch (error) {
      // Only a wrong code keeps its try: a hub error must not use up the owner's pairing.
      if (!(error instanceof ApiError && error.code === 'PAIRING_CODE_INVALID'))
        pairingTries.giveBack();
      throw error;
    }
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
      // A removed terminal stops hearing orders and money now, not at the next check (A6-05).
      app.realtime.closeDevice(id);
      return reply.status(204).send();
    },
  );

  done();
};
