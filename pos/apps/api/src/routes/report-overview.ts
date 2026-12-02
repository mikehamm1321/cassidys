import type { FastifyPluginCallback } from 'fastify';
import { SalesReportQuerySchema, type OverviewReport } from '@cassidys/contracts';
import { OverviewReportStore } from '@cassidys/database';
import { CALIFORNIA_LABOR } from '@cassidys/domain';
import { requireStaff } from '../auth';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * RPT-O: GET /v1/reports/overview?from&to (REPORTS_VIEW). The headline figures and the
 * "Needs a look" list (docs/specifications/REPORTS.md, "Overview and Needs a look"). Read
 * only: no audit row, no idempotency key, one read-only snapshot. The labor parts are read
 * and sent only to someone holding PAY_RATES_MANAGE (the owner, Q-45); for anyone else they
 * are absent, never sent empty.
 */
export const reportOverviewRoutes: FastifyPluginCallback = (app, _options, done) => {
  app.get(
    '/reports/overview',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request): Promise<OverviewReport> => {
      const staff = requireStaff(request);
      const range = parseWith(SalesReportQuerySchema, request.query, 'query');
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
      return new OverviewReportStore(app.reportDb ?? app.db).report(app.locationId, range, {
        generatedAt: app.clock.now(),
        includeLabor: staff.permissions.includes('PAY_RATES_MANAGE'),
        // The time clock's policy, exactly as the labor reports build it.
        policy: {
          ...CALIFORNIA_LABOR,
          timeZone: app.location.timeZone,
          workdayStart: app.location.businessDayCutoff.slice(0, 5),
        },
      });
    },
  );
  done();
};
