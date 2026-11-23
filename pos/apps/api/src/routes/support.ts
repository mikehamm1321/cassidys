import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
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

/** Bytes (UTF-8) of report text one device may send in a minute: message and both stacks. */
export const CLIENT_ERROR_BYTES_PER_MINUTE = 200_000;

/**
 * Per device, a sliding minute of what was accepted: entries and bytes. A batch is taken whole
 * or not at all, so a refused batch costs nothing. In memory, like MinuteLimiter: one hub
 * process serves the screens, and a restart forgetting the window is harmless. A batch bigger
 * than the byte budget on its own is accepted only into an empty minute (the screen cannot
 * split what it already sent; the work it causes is bounded and linear).
 */
export class ReportBudget {
  private readonly windows = new Map<string, { at: number; entries: number; bytes: number }[]>();

  constructor(
    private readonly entriesPerMinute: number,
    private readonly bytesPerMinute: number,
    private readonly now: () => number,
  ) {}

  /** Take the batch: undefined when taken, or the seconds until it would fit. */
  take(key: string, entries: number, bytes: number): number | undefined {
    const t = this.now();
    const recent = (this.windows.get(key) ?? []).filter((r) => r.at > t - 60_000);
    let usedEntries = 0;
    let usedBytes = 0;
    for (const r of recent) {
      usedEntries += r.entries;
      usedBytes += r.bytes;
    }
    const fits = (e: number, b: number) =>
      e + entries <= this.entriesPerMinute && (b + bytes <= this.bytesPerMinute || b === 0);
    if (fits(usedEntries, usedBytes)) {
      recent.push({ at: t, entries, bytes });
      this.windows.set(key, recent);
      return undefined;
    }
    if (recent.length === 0) this.windows.delete(key);
    else this.windows.set(key, recent);
    for (const r of recent) {
      usedEntries -= r.entries;
      usedBytes -= r.bytes;
      if (fits(usedEntries, usedBytes)) return Math.max(1, Math.ceil((r.at + 60_000 - t) / 1000));
    }
    return 60;
  }
}

/** Only what identifies a failure: never an error's message, detail or parameters. */
function failureShape(error: unknown): { errorClass: string; code?: string } {
  const errorClass =
    typeof error === 'object' && error !== null
      ? (((error as { constructor?: { name?: unknown } }).constructor?.name as
          string | undefined) ?? 'Object')
      : typeof error;
  const raw: unknown =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return typeof raw === 'string' && /^[0-9A-Z_]{1,40}$/.test(raw)
    ? { errorClass, code: raw }
    : { errorClass };
}

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4): screens report crashes, errors and
 * freezes and say they are alive; managers and the owner read and close the incidents.
 *
 * - POST /client-errors (a paired device; nobody needs to be signed in). No Idempotency-Key:
 *   a duplicated report only raises a count. CLIENT_ERRORS_PER_MINUTE counts ENTRIES in
 *   `reports` (batch items) per device: not HTTP requests, and not the `count` field (a single
 *   entry with count 1000 is one). CLIENT_ERROR_BYTES_PER_MINUTE counts the UTF-8 bytes of the
 *   messages and stacks. The whole batch must fit both before any of it is counted: a batch
 *   that does not is refused whole and costs nothing (429 CLIENT_ERRORS_LIMITED, Retry-After).
 * - POST /screens/check-in (a paired device) -> 204.
 * - GET /support/incidents, GET /support/incidents/:id, POST …/:id/acknowledge and …/resolve
 *   (DEVICE_REGISTER: managers and the owner). Another location's incident is 404.
 *
 * Every text is cleaned by the store before it is fingerprinted or written. A database
 * error's text never reaches a response or the log (it can quote what was being written):
 * failures become a plain 503 without the original error attached, and the log gets one line
 * with the route, the error's class and its SQLSTATE or code: nothing else of it.
 */
export const supportRoutes: FastifyPluginCallback = (app, _options, done) => {
  const budget = new ReportBudget(CLIENT_ERRORS_PER_MINUTE, CLIENT_ERROR_BYTES_PER_MINUTE, () =>
    app.clock.now().getTime(),
  );
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Support needs the hub database');
    return new SupportIncidentStore(app.db, app.idGen);
  };
  const safe = async <T>(request: FastifyRequest, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const route = `${request.method} ${request.routeOptions.url ?? ''}`;
      request.log.warn({ route, ...failureShape(error) }, 'support store failed');
      throw ApiError.unavailable('Support is temporarily unavailable');
    }
  };
  const notFound = () =>
    new ApiError(404, 'SUPPORT_INCIDENT_NOT_FOUND', 'That support incident was not found');
  const IdParams = z.object({ id: z.uuid() }).strict();

  app.post('/client-errors', { config: { auth: { mode: 'device' } } }, async (request, reply) => {
    const device = requireDevice(request);
    const batch = parseWith(ClientErrorBatchSchema, request.body, 'body');
    // Entries in `reports` (not requests, not `count`) and the bytes of their texts.
    let bytes = 0;
    for (const r of batch.reports)
      bytes +=
        Buffer.byteLength(r.message) +
        Buffer.byteLength(r.stack ?? '') +
        Buffer.byteLength(r.componentStack ?? '');
    const retryAfterSeconds = budget.take(device.id, batch.reports.length, bytes);
    if (retryAfterSeconds !== undefined) {
      void reply.header('retry-after', String(retryAfterSeconds));
      throw new ApiError(429, 'CLIENT_ERRORS_LIMITED', 'Too many error reports from this screen', {
        retryable: true,
        details: { retryAfterSeconds },
      });
    }
    const receipt = await safe(request, () =>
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
      await safe(request, () =>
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
      return safe(request, () => store().list(app.locationId, query.status));
    },
  );

  app.get(
    '/support/incidents/:id',
    { config: { auth: { permission: 'DEVICE_REGISTER' } } },
    async (request) => {
      const { id } = parseWith(IdParams, request.params, 'params');
      const detail = await safe(request, () => store().detail(app.locationId, id));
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
        const detail = await safe(request, () =>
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
