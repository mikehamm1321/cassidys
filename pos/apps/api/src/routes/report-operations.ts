import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { SalesReportQuerySchema } from '@cassidys/contracts';
import { OperationsReportStore } from '@cassidys/database';
import { ApiError, parseWith } from '../errors';
import { csvRoute, OPERATIONS_CSV, operationsCsvRows } from './report-csv';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * Wave 10: GET /v1/reports/operations?from&to (REPORTS_VIEW): sales and money leaks by
 * employee. Read-only: no audit row, no idempotency key. Managers only: it names staff.
 */
export const reportOperationsRoutes: FastifyPluginCallback = (app, _options, done) => {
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
    return new OperationsReportStore(app.reportDb).report(app.locationId, range, app.clock.now());
  };
  app.get('/reports/operations', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request),
  );
  // Wave 16 (w53): each table as CSV, with the same dates and rules.
  csvRoute(app, 'operations', OPERATIONS_CSV, load, operationsCsvRows);
  done();
};
