import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { CustomersReportQuerySchema } from '@cassidys/contracts';
import { CustomersReportStore } from '@cassidys/database';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';
import { csvRoute, CUSTOMERS_CSV, customersCsvRows } from './report-csv';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * Wave 10: GET /v1/reports/customers?from&to. It names customers, so it needs both
 * REPORTS_VIEW (the auth layer) and CUSTOMER_VIEW (checked here, with the auth layer's own
 * 403). Read-only and not audited: the neighbouring customer search and profile reads are
 * not audited either (only a privacy export and a call transcript read are). Nothing here
 * logs a name: a database failure becomes a plain 503 without its raw message.
 */
export const reportCustomersRoutes: FastifyPluginCallback = (app, _options, done) => {
  // The JSON and every CSV make the same checks: REPORTS_VIEW and CUSTOMER_VIEW.
  const load = async (request: FastifyRequest) => {
    if (!requireStaff(request).permissions.includes('CUSTOMER_VIEW'))
      throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        details: { permission: 'CUSTOMER_VIEW' },
      });
    const range = parseWith(CustomersReportQuerySchema, request.query, 'query');
    const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    const db = app.reportDb;
    if (db === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    try {
      return await new CustomersReportStore(db).report(app.locationId, range, app.clock.now());
    } catch {
      // Database diagnostics can carry row values (names); keep them out of logs and replies.
      throw new ApiError(
        503,
        'REPORTS_UNAVAILABLE',
        'Customer reports are temporarily unavailable',
        {
          retryable: true,
        },
      );
    }
  };
  app.get('/reports/customers', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request),
  );
  // Wave 16 (w53): the best customers and the regulars who stopped, as CSV (names only).
  csvRoute(app, 'customers', CUSTOMERS_CSV, load, customersCsvRows);
  done();
};
