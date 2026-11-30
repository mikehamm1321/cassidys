import type { FastifyPluginCallback } from 'fastify';
import { ReportDrillQuerySchema } from '@cassidys/contracts';
import { ReportDrillStore } from '@cassidys/database';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * RPT-R56 (audit G7): the orders behind a report figure, for managers (REPORTS_VIEW):
 * GET /v1/reports/orders?from&to&channel&type&employee&hour&kitchenHour&date&item&zone&driver
 * &lateMinutes&order. The newest 200, with how many there are in all and their totals. Read
 * only: no audit row, no idempotency key, the reports' own pool. Same range rules and errors as
 * the sales report; a `date` outside the range is refused. Never a customer's name, phone or
 * address.
 */
export const reportDrillRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.get('/reports/orders', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) => {
    const query = parseWith(ReportDrillQuerySchema, request.query, 'query');
    const { from, to, ...filters } = query;
    const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
    if (days < 1)
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The start date is after the end date');
    if (days > MAX_DAYS)
      throw ApiError.badRequest(
        'REPORT_RANGE_INVALID',
        `A report covers at most ${String(MAX_DAYS)} days`,
      );
    if (filters.date !== undefined && (filters.date < from || filters.date > to))
      throw ApiError.badRequest('REPORT_RANGE_INVALID', 'The day must be within the dates');
    if (app.reportDb === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new ReportDrillStore(app.reportDb).orders(
      app.locationId,
      { from, to },
      filters,
      app.clock.now(),
    );
  });
  done();
};
