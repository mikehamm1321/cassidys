import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import { TrendReportQuerySchema } from '@cassidys/contracts';
import { TrendReportStore } from '@cassidys/database';
import { ApiError, parseWith } from '../errors';
import { csvRoute, TREND_CSV, trendCsvRows } from './report-csv';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * Wave 10 trend report for managers (REPORTS_VIEW): GET /v1/reports/trend?from&to, and
 * RPT-R56 `&compare=previous|weekday4|lastYear` (the days just before when left out). Read
 * only: no audit row, no idempotency key. Same range rules and errors as the sales report.
 */
export const reportTrendRoutes: FastifyPluginCallback = (app, _options, done) => {
  const load = async (request: FastifyRequest) => {
    const { compare, ...range } = parseWith(TrendReportQuerySchema, request.query, 'query');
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
    return new TrendReportStore(app.reportDb).report(
      app.locationId,
      range,
      app.clock.now(),
      // RPT-R56: the days just before unless the query names another comparison.
      compare ?? 'previous',
    );
  };
  app.get('/reports/trend', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request),
  );
  // Wave 16 (w53): each table as CSV, with the same dates and rules.
  csvRoute(app, 'trend', TREND_CSV, load, trendCsvRows);
  done();
};
