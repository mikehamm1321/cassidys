import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { SalesReportQuerySchema } from '@cassidys/contracts';
import { ServiceReportStore } from '@cassidys/database';
import { ApiError, parseWith } from '../errors';
import { csvRoute, SERVICE_CSV, serviceCsvRows } from './report-csv';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * Wave 10: the service report for managers (REPORTS_VIEW), GET /v1/reports/service?from&to.
 * Read-only: kitchen, delivery and driver times; same range rules as the sales report.
 */
export const reportServiceRoutes: FastifyPluginCallback = (app, _options, done) => {
  const load = async (request: FastifyRequest) => {
    const range = parseWith(SalesReportQuerySchema, request.query, 'query');
    const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    if (app.reportDb === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new ServiceReportStore(app.reportDb).report(app.locationId, range, app.clock.now());
  };
  app.get('/reports/service', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request),
  );
  // Wave 16 (w53): each table as CSV, with the same dates and rules.
  csvRoute(app, 'service', SERVICE_CSV, load, serviceCsvRows);
  done();
};
