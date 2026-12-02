import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { KitchenActionSchema } from '@cassidys/contracts';
import { KitchenError, KitchenStore } from '@cassidys/database';
import { requireStaff, type StaffPrincipal } from '../auth';
import { ApiError, parseWith } from '../errors';
import { replanQuietly } from './dispatch-plan';

/** A terminal changed the order between our read and our write: read again, a few times. */
const FOLLOW_TRIES = 3;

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
  /**
   * Q-91 (owner, 2026-11-23): the order follows the kitchen. The bump that leaves every
   * kitchen ticket of an order done marks the order Ready; a recall while it is Ready puts
   * it back to being made. Once the food has left, or when the counter already marked it,
   * nothing changes. The ticket is saved before this runs and this can never fail it: if
   * the order could not follow, the counter marks it Ready by hand, as before.
   */
  const orderFollows = async (
    ticketId: string,
    action: 'BUMP' | 'RECALL',
    staff: StaffPrincipal,
    log: { warn: (details: object, message: string) => void },
  ) => {
    const orders = app.orders;
    if (orders === undefined) return;
    try {
      for (let attempt = 1; attempt <= FOLLOW_TRIES; attempt++) {
        const progress = await service().orderProgress(app.locationId, ticketId);
        if (progress === undefined) return;
        const order = await orders.get(progress.orderId);
        if (order === undefined) return;
        const ready = action === 'BUMP' && order.fulfillmentStatus === 'IN_PRODUCTION';
        const back = action === 'RECALL' && order.fulfillmentStatus === 'READY';
        if (!(ready && progress.allBumped) && !back) return;
        try {
          if (ready)
            await orders.fulfillment(
              order.id,
              { expectedRevision: order.revision, action: 'READY' },
              staff,
            );
          else await orders.kitchenRecalled(order.id, order.revision, staff);
          return;
        } catch (error) {
          const moved = error instanceof ApiError && error.code === 'ORDER_REVISION_CONFLICT';
          if (!moved || attempt === FOLLOW_TRIES) throw error;
        }
      }
    } catch (error) {
      // The message may name a customer or an address: only its kind is logged.
      log.warn(
        { ticketId, action, error: error instanceof ApiError ? error.code : 'UNEXPECTED' },
        'the order did not follow the kitchen screen',
      );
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
      if (body.action !== 'START') {
        await orderFollows(result.ticketId, body.action, staff, request.log);
        await replanQuietly(app);
      }
      return result;
    },
  );
  done();
};
