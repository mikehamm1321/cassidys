import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import { PrintActionSchema, PrintCheckSchema } from '@cassidys/contracts';
import {
  PrintJobStore,
  PrintManagementError,
  PrintManagerStore,
  PrinterHealthStore,
} from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

export const printingRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const database = () => {
    if (!app.db) throw new ApiError(503, 'PRINTING_UNAVAILABLE', 'Printing needs the hub database');
    return app.db;
  };
  app.get('/printing', { config: { auth: { permission: 'PRINT_MANAGE' } } }, () =>
    new PrintManagerStore(database(), app.clock, app.idGen).snapshot(app.locationId),
  );
  app.get('/printing/health', { config: { auth: {} } }, () =>
    new PrinterHealthStore(database(), app.clock, app.idGen).summary(app.locationId, {
      requireKitchenStation: app.config.NODE_ENV === 'production',
      scheduleLeadMinutes: app.config.SCHEDULE_PREP_LEAD_MINUTES,
    }),
  );
  for (const action of ['test', 'retry', 'reprint', 'reroute'] as const) {
    app.post(
      `/printing/${action === 'test' ? 'printers' : 'jobs'}/:id/${action}`,
      { config: { auth: { permission: 'PRINT_MANAGE' }, idempotency: {} } },
      async (request) => {
        const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
        const parsed = PrintActionSchema.safeParse(request.body);
        if (!parsed.success)
          throw ApiError.unprocessable(
            'PRINT_REASON_REQUIRED',
            'Enter a reason of 1–200 characters',
          );
        const { reason } = parsed.data;
        const principal = requireStaff(request);
        const actor = { deviceId: principal.deviceId, employeeId: principal.employee.id };
        const key = `${actor.deviceId}:${String(request.headers['idempotency-key'])}`;
        const db = database();
        try {
          if (action === 'reroute') {
            const job = await db
              .selectFrom('print_jobs')
              .select('id')
              .where('id', '=', id)
              .where('location_id', '=', app.locationId)
              .executeTakeFirst();
            if (!job) throw new PrintManagementError('NOT_FOUND', 'Print job not found');
            await new PrintJobStore(db).rerouteToBackup({
              jobId: id,
              locationId: app.locationId,
              key,
              reason,
              actor,
              now: app.clock.now(),
              auditId: app.idGen.next(),
            });
            return { jobId: id };
          }
          return await new PrintManagerStore(db, app.clock, app.idGen).act({
            locationId: app.locationId,
            targetId: id,
            key,
            reason,
            actor,
            action: action === 'test' ? 'TEST' : action === 'retry' ? 'RETRY' : 'REPRINT',
          });
        } catch (error) {
          if (error instanceof PrintManagementError)
            throw new ApiError(
              error.kind === 'NOT_FOUND' ? 404 : error.kind === 'KEY_REUSED' ? 422 : 409,
              `PRINT_${error.kind}`,
              error.message,
            );
          throw error;
        }
      },
    );
  }
  // A manager's paper check of an uncertain or failed job (M10-T09 runbook gap).
  app.post(
    '/printing/jobs/:id/check',
    { config: { auth: { permission: 'PRINT_MANAGE' }, idempotency: {} } },
    async (request) => {
      const { id } = parseWith(z.object({ id: z.uuid() }), request.params, 'params');
      const parsed = PrintCheckSchema.safeParse(request.body);
      if (!parsed.success)
        throw ApiError.unprocessable(
          'PRINT_CHECK_INVALID',
          'Say what the paper showed (printed or not needed) and give a reason',
        );
      const principal = requireStaff(request);
      const actor = { deviceId: principal.deviceId, employeeId: principal.employee.id };
      try {
        return await new PrintManagerStore(database(), app.clock, app.idGen).act({
          locationId: app.locationId,
          targetId: id,
          key: `${actor.deviceId}:${String(request.headers['idempotency-key'])}`,
          reason: parsed.data.reason,
          actor,
          action: 'CHECK',
          outcome: parsed.data.outcome,
        });
      } catch (error) {
        if (error instanceof PrintManagementError)
          throw new ApiError(
            error.kind === 'NOT_FOUND' ? 404 : error.kind === 'KEY_REUSED' ? 422 : 409,
            `PRINT_${error.kind}`,
            error.message,
          );
        throw error;
      }
    },
  );
  done();
};
