import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  CLIENT_ERRORS_PER_MINUTE,
  ClientErrorBatchSchema,
  ClientErrorReceiptSchema,
  ScreenCheckInSchema,
  SupportIncidentActionSchema,
  SupportIncidentListQuerySchema,
} from '@cassidys/contracts';
import { SupportIncidentStore } from '@cassidys/database';
import { requireDevice, requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { MinuteLimiter } from '../integration/rate-limit';

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4): screens report crashes, errors and
 * freezes and say they are alive; managers and the owner read and close the incidents.
 *
 * - POST /client-errors (a paired device; nobody needs to be signed in). No Idempotency-Key:
 *   a duplicated report only raises a count. CLIENT_ERRORS_PER_MINUTE counts ENTRIES in
 *   `reports` (batch items) per device: not HTTP requests, and not the `count` field (a single
 *   entry with count 1000 is one). A batch that would pass the limit is refused whole (429
 *   CLIENT_ERRORS_LIMITED with Retry-After); the entries counted before the refusal stay
 *   counted, so a flooding screen keeps being refused.
 * - POST /screens/check-in (a paired device) -> 204.
 * - GET /support/incidents, GET /support/incidents/:id, POST …/:id/acknowledge and …/resolve
 *   (DEVICE_REGISTER: managers and the owner). Another location's incident is 404.
 *
 * Every text is cleaned by the store before it is fingerprinted or written. A database
 * error's text never reaches a response or the log (it can quote what was being written):
 * failures become a plain 503 without the original error attached.
 */
export const supportRoutes: FastifyPluginCallback = (app, _options, done) => {
  const limiter = new MinuteLimiter(CLIENT_ERRORS_PER_MINUTE, () => app.clock.now().getTime());
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Support needs the hub database');
    return new SupportIncidentStore(app.db, app.idGen);
  };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw ApiError.unavailable('Support is temporarily unavailable');
    }
  };
  const notFound = () =>
    new ApiError(404, 'SUPPORT_INCIDENT_NOT_FOUND', 'That support incident was not found');
  const IdParams = z.object({ id: z.uuid() }).strict();

  app.post('/client-errors', { config: { auth: { mode: 'device' } } }, async (request, reply) => {
    const device = requireDevice(request);
    const batch = parseWith(ClientErrorBatchSchema, request.body, 'body');
    // One try per entry in `reports` (not per request, not per `count`).
    for (const _entry of batch.reports) {
      const taken = limiter.take(device.id);
      if (!taken.ok) {
        void reply.header('retry-after', String(taken.retryAfterSeconds));
        throw new ApiError(
          429,
          'CLIENT_ERRORS_LIMITED',
          'Too many error reports from this screen',
          {
            retryable: true,
            details: { retryAfterSeconds: taken.retryAfterSeconds },
          },
        );
      }
    }
    const receipt = await safe(() =>
      store().report(
        app.locationId,
        { id: device.id, name: device.name },
        batch.reports,
        app.clock.now(),
      ),
    );
    return ClientErrorReceiptSchema.parse(receipt);
  });

  app.post(
    '/screens/check-in',
    { config: { auth: { mode: 'device' } } },
    async (request, reply) => {
      const device = requireDevice(request);
      const body = parseWith(ScreenCheckInSchema, request.body, 'body');
      await safe(() =>
        store().checkIn(
          app.locationId,
          device.id,
          body.app,
          body.appVersion,
          body.closing,
          app.clock.now(),
        ),
      );
      return reply.status(204).send();
    },
  );

  app.get(
    '/support/incidents',
    { config: { auth: { permission: 'DEVICE_REGISTER' } } },
    async (request) => {
      const query = parseWith(SupportIncidentListQuerySchema, request.query ?? {}, 'query');
      return safe(() => store().list(app.locationId, query.status));
    },
  );

  app.get(
    '/support/incidents/:id',
    { config: { auth: { permission: 'DEVICE_REGISTER' } } },
    async (request) => {
      const { id } = parseWith(IdParams, request.params, 'params');
      const detail = await safe(() => store().detail(app.locationId, id));
      if (detail === undefined) throw notFound();
      return detail;
    },
  );

  for (const action of ['acknowledge', 'resolve'] as const)
    app.post(
      `/support/incidents/:id/${action}`,
      { config: { auth: { permission: 'DEVICE_REGISTER' } } },
      async (request) => {
        const staff = requireStaff(request);
        const { id } = parseWith(IdParams, request.params, 'params');
        const { note } = parseWith(SupportIncidentActionSchema, request.body ?? {}, 'body');
        const now = app.clock.now();
        const detail = await safe(() =>
          action === 'acknowledge'
            ? store().acknowledge(app.locationId, id, staff.employee.displayName, note, now)
            : store().resolve(app.locationId, id, staff.employee.displayName, note, now),
        );
        if (detail === undefined) throw notFound();
        return detail;
      },
    );

  done();
};
