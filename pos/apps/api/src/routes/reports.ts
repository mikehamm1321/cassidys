import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  SalesReportQuerySchema,
  SalesReportSectionSchema,
  type SalesReport,
  type SalesReportSection,
} from '@cassidys/contracts';
import { SalesReportStore } from '@cassidys/database';
import { csvDollars, csvPercent, toCsv, type CsvCell } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included). */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

/**
 * M9-T07 sales reports for managers (REPORTS_VIEW): GET /v1/reports/sales?from&to as JSON,
 * and each section as CSV at /v1/reports/sales/<section>.csv?from&to.
 */
export const reportRoutes: FastifyPluginCallback = (app, _opts, done) => {
  const load = async (query: unknown): Promise<SalesReport> => {
    const range = parseWith(SalesReportQuerySchema, query, 'query');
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
    return new SalesReportStore(app.db).report(app.locationId, range, app.clock.now());
  };

  app.get('/reports/sales', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );

  const params = z.object({ file: z.string() });
  app.get(
    '/reports/sales/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = SalesReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(csvRows(section.data, report)));
    },
  );
  done();
};

/** One section as CSV rows, header first. */
export function csvRows(section: SalesReportSection, r: SalesReport): CsvCell[][] {
  switch (section) {
    case 'product-mix':
      return [
        ['Item', 'Size', 'Quantity', 'Gross', 'Discounts', 'Net', 'Share %'],
        ...r.productMix.map((p) => [
          p.itemName,
          p.variantName,
          p.quantity,
          csvDollars(p.grossCents),
          csvDollars(p.discountCents),
          csvDollars(p.netCents),
          csvPercent(p.shareBps),
        ]),
      ];
    case 'discounts':
      return [
        ['Kind', 'Label', 'Uses', 'Orders', 'Amount'],
        ...r.discounts.map((d) => [d.kind, d.label, d.uses, d.orders, csvDollars(d.cents)]),
      ];
    case 'hourly':
      return [
        ['Hour', 'Orders', 'Net'],
        ...r.hourly.map((h) => [
          `${String(h.hour).padStart(2, '0')}:00`,
          h.orders,
          csvDollars(h.netCents),
        ]),
      ];
    case 'channels':
      return [
        ['Channel', 'Order type', 'Orders', 'Net', 'Average ticket'],
        ...r.channels.map((c) => [
          c.channel,
          c.fulfillmentType,
          c.orders,
          csvDollars(c.netCents),
          csvDollars(c.averageCents),
        ]),
      ];
  }
}
