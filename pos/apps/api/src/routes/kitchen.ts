import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { KitchenActionSchema } from '@cassidys/contracts';
import { KitchenError, KitchenStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { replanQuietly } from './dispatch-plan';

export const kitchenRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const service = () => {
    if (!app.db) throw ApiError.unavailable('Kitchen needs the hub database');
    return new KitchenStore(app.db, app.clock, app.idGen);
  };
  const checked = async <T>(action: () => Promise<T>) => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof KitchenError)
        throw new ApiError(
          error.kind === 'NOT_FOUND' ? 404 : error.kind === 'KEY_REUSED' ? 422 : 409,
          `KITCHEN_${error.kind}`,
          error.message,
        );
      throw error;
    }
  };
  app.get('/kitchen/stations', { config: { auth: {} } }, async () => ({
    stations: await service().stations(app.locationId),
  }));
  app.get('/kitchen/tickets', { config: { auth: {} } }, async (request) => {
    const { station } = parseWith(z.object({ station: z.uuid() }), request.query, 'query');
    return checked(() => service().queue(app.locationId, station));
  });
  app.post(
    '/kitchen/events',
    { config: { auth: { permission: 'KITCHEN_BUMP' }, idempotency: {} } },
    async (request) => {
      const body = parseWith(KitchenActionSchema, request.body, 'body');
      const staff = requireStaff(request);
      const result = await checked(() =>
        service().act({
          ...body,
          locationId: app.locationId,
          key: `${staff.deviceId}:${String(request.headers['idempotency-key'])}`,
          actor: { deviceId: staff.deviceId, employeeId: staff.employee.id },
        }),
      );
      // Food coming off the line (or going back on it) is when the delivery plan is worth
      // another look: now, not at the planner's next timer pass. After the bump is saved,
      // and never able to fail it (`replanQuietly`). "Got it" changes nothing a plan reads.
      if (body.action !== 'START') await replanQuietly(app);
      return result;
    },
  );
  done();
};
