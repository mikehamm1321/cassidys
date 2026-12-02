import type { FastifyPluginCallback } from 'fastify';
import {
  PaymentReminderRemovedSchema,
  type PaymentReminderRemovedResult,
} from '@cassidys/contracts';
import { PaymentReminderStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/**
 * Q-93 (owner, 2026-11-23): a terminal tells the hub that a person removed a "payment taken,
 * not recorded" reminder. Anyone signed in may (as anyone may remove one); the hub writes it
 * in the activity log and does nothing else. The terminal says it again with the same key
 * until it hears the answer, so it is written once.
 */
export const paymentReminderRoutes: FastifyPluginCallback = (app, _opts, done) => {
  app.post(
    '/payment-reminders/removed',
    { config: { auth: {}, idempotency: {} } },
    async (request, reply): Promise<PaymentReminderRemovedResult> => {
      if (app.db === undefined)
        throw ApiError.unavailable('The activity log needs the hub database');
      const body = parseWith(PaymentReminderRemovedSchema, request.body, 'body');
      const staff = requireStaff(request);
      await new PaymentReminderStore(app.db, app.clock, app.idGen).removed(app.locationId, body, {
        deviceId: staff.deviceId,
        employeeId: staff.employee.id,
      });
      void reply.status(201);
      return { recorded: true };
    },
  );
  done();
};
