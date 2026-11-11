import type { FastifyPluginCallback } from 'fastify';
import { TrendReportQuerySchema } from '@cassidys/contracts';
import { TrendReportStore } from '@cassidys/database';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * Wave 10 trend report for managers (REPORTS_VIEW): GET /v1/reports/trend?from&to. Read
 * only: no audit row, no idempotency key. Same range rules and errors as the sales report.
 */
export const reportTrendRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.get(
    '/reports/trend',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request) => {
      const range = parseWith(TrendReportQuerySchema, request.query, 'query');
      const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
      if (days < 1)
        throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
      if (days > MAX_DAYS)
        throw ApiError.badRequest(
          'REPORT_RANGE_INVALID',
          `A report covers at most ${String(MAX_DAYS)} days`,
        );
      if (app.db === undefined)
        throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
          retryable: true,
        });
      return new TrendReportStore(app.db).report(app.locationId, range, app.clock.now());
    },
  );
  done();
};
