import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  HourlyReportQuerySchema,
  HourlyReportSectionSchema,
  TillReportQuerySchema,
  type HourlyHalf,
  type HourlyReport,
  type HourlyReportSection,
} from '@cassidys/contracts';
import { HourlyReportStore, TillStore } from '@cassidys/database';
import { csvDollars, csvPercent, toCsv, type CsvCell } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;
const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/**
 * RPT-S3 and S4 (owner, 2026-12-01), both read only and for managers (REPORTS_VIEW), on the
 * reports' own database pool, with the sales report's range rules and errors:
 * - GET /v1/reports/hourly?from&to: hour by hour, by menu group and order type, with the half
 *   hours; its tables as CSV at /v1/reports/hourly/<groups|tickets>.csv?from&to.
 * - GET /v1/reports/till?from&to: the till of each day in the range.
 */
export const reportHourlyRoutes: FastifyPluginCallback = (app, _options, done) => {
  const range = (query: unknown, schema: typeof HourlyReportQuerySchema) => {
    const r = parseWith(schema, query, 'query');
    const days = (Date.parse(r.to) - Date.parse(r.from)) / DAY_MS + 1;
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
    return { r, db: app.reportDb };
  };
  const load = (query: unknown): Promise<HourlyReport> => {
    const { r, db } = range(query, HourlyReportQuerySchema);
    return new HourlyReportStore(db).report(app.locationId, r, app.clock.now());
  };

  app.get('/reports/hourly', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );
  const params = z.object({ file: z.string() });
  app.get(
    '/reports/hourly/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = HourlyReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="hourly-${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(hourlyCsvRows(section.data, report)));
    },
  );

  app.get('/reports/till', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) => {
    const { r, db } = range(request.query, TillReportQuerySchema);
    return new TillStore(db, app.clock, app.idGen).report(app.locationId, r, app.clock.now());
  });
  done();
};

/** "11:00 AM" from the local hour. */
export function hourLabel(hour: number): string {
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${String(h)}:00 ${hour < 12 ? 'AM' : 'PM'}`;
}

/** One table of the hourly report as CSV rows, header first, hours in the day's order. */
export function hourlyCsvRows(section: HourlyReportSection, r: HourlyReport): CsvCell[][] {
  const halves = (first: HourlyHalf, second: HourlyHalf) => [
    first.count,
    csvDollars(first.netCents),
    second.count,
    csvDollars(second.netCents),
  ];
  if (section === 'groups')
    return [
      [
        'Hour',
        'Menu group',
        'Order type',
        'Units',
        'Net',
        'Units % of group',
        '1st half units',
        '1st half net',
        '2nd half units',
        '2nd half net',
      ],
      ...r.hours.flatMap((h) =>
        h.groups.map((g) => [
          hourLabel(h.hour),
          g.name,
          ORDER_TYPE[g.fulfillmentType] ?? g.fulfillmentType,
          g.units,
          csvDollars(g.netCents),
          csvPercent(g.unitShareBps),
          ...halves(g.first, g.second),
        ]),
      ),
    ];
  return [
    [
      'Hour',
      'Order type',
      'Orders',
      'Net',
      'Average ticket',
      '% of net sales',
      '1st half orders',
      '1st half net',
      '2nd half orders',
      '2nd half net',
    ],
    ...r.hours.flatMap((h) => [
      ...h.tickets.map((t) => [
        hourLabel(h.hour),
        ORDER_TYPE[t.fulfillmentType] ?? t.fulfillmentType,
        t.orders,
        csvDollars(t.netCents),
        csvDollars(t.averageCents),
        '',
        ...halves(t.first, t.second),
      ]),
      [
        hourLabel(h.hour),
        'All',
        h.orders,
        csvDollars(h.netCents),
        '',
        csvPercent(h.shareBps),
        ...halves(h.first, h.second),
      ],
    ]),
    ...(r.untimed.orders > 0
      ? [
          [
            'Not recorded as sent',
            'All',
            r.untimed.orders,
            csvDollars(r.untimed.netCents),
            '',
            '',
            '',
            '',
            '',
            '',
          ],
        ]
      : []),
  ];
}
