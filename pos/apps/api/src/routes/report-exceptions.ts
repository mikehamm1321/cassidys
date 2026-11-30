import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import {
  EXCEPTION_KIND_LABELS,
  SalesReportQuerySchema,
  type ExceptionsReport,
} from '@cassidys/contracts';
import { ExceptionsReportStore } from '@cassidys/database';
import { csvDollars, type CsvCell } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';
import { csvRoute } from './report-csv';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * RPT-R4: GET /v1/reports/exceptions?from&to (REPORTS_VIEW): events to review, with each
 * employee's rate per 100 orders against the shop's median. Read-only: no audit row, no
 * idempotency key. Managers only: it names staff. CSV: /v1/reports/exceptions/rows.csv and
 * /v1/reports/exceptions/employees.csv, with the same dates and rules.
 */
export const reportExceptionsRoutes: FastifyPluginCallback = (app, _options, done) => {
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
    if (app.db === undefined)
      throw new ApiError(503, 'REPORTS_UNAVAILABLE', 'Reports need the hub database', {
        retryable: true,
      });
    return new ExceptionsReportStore(app.reportDb ?? app.db).report(
      app.locationId,
      range,
      app.clock.now(),
    );
  };
  app.get('/reports/exceptions', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request),
  );
  csvRoute(app, 'exceptions', EXCEPTIONS_CSV, load, exceptionsCsvRows);
  done();
};

export const EXCEPTIONS_CSV = ['rows', 'employees'] as const;

/** Hundredths per 100 orders as "7.50"; blank when there is no rate. */
const rate = (h: number | null) => (h === null ? '' : (h / 100).toFixed(2));

/**
 * The rows in the report's order (dollars for amounts, blank where a kind has none), and one
 * line per employee and kind with an event: count, rate per 100 orders, the shop's median and
 * "To review" when the rate is above usual. Text cells pass through the CSV formula guard.
 */
export function exceptionsCsvRows(
  section: (typeof EXCEPTIONS_CSV)[number],
  r: ExceptionsReport,
): CsvCell[][] {
  switch (section) {
    case 'rows':
      return [
        [
          'Kind',
          'When',
          'Business date',
          'Order',
          'Employee',
          'Amount',
          'Reason',
          'Detail',
          'Approved by',
        ],
        ...r.rows.map((x) => [
          EXCEPTION_KIND_LABELS[x.kind],
          x.at,
          x.businessDate,
          x.orderNumber ?? '',
          x.employee.name,
          x.amountCents === null ? '' : csvDollars(x.amountCents),
          x.reason ?? '',
          x.detail ?? '',
          x.approvedBy ?? '',
        ]),
      ];
    case 'employees': {
      const median = new Map(r.medians.map((m) => [m.kind, m.medianPer100Hundredths]));
      return [
        [
          'Employee',
          'Orders',
          'Kind',
          'Events',
          'Per 100 orders',
          'Shop median per 100 orders',
          'To review',
        ],
        ...r.employees.flatMap((e) =>
          e.kinds
            .filter((k) => k.count > 0)
            .map((k) => [
              e.name,
              e.orders,
              EXCEPTION_KIND_LABELS[k.kind],
              k.count,
              rate(k.ratePer100Hundredths),
              rate(median.get(k.kind) ?? null),
              k.aboveUsual ? 'Above usual' : '',
            ]),
        ),
      ];
    }
  }
}
