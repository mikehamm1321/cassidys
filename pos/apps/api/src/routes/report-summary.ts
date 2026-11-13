import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  SummaryReportQuerySchema,
  SummaryReportSectionSchema,
  type SummaryReport,
  type SummaryReportSection,
} from '@cassidys/contracts';
import { SummaryReportStore } from '@cassidys/database';
import { csvDollars, csvPercent, quantityText, toCsv, type CsvCell } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/** The longest range one report covers (a year, leap day included), as the sales report. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;

const CHANNEL: Record<string, string> = {
  COUNTER: 'Counter',
  PHONE: 'Phone',
  AI_PHONE: 'AI phone',
  WEB: 'Web',
  MARKETPLACE: 'Marketplace',
};
const ORDER_TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};

/**
 * Wave 16 business summary for managers (REPORTS_VIEW): GET /v1/reports/summary?from&to as
 * JSON, and its tables as CSV at /v1/reports/summary/<section>.csv?from&to, as the sales
 * report does. Read only: no audit row, no idempotency key. Same range rules and errors as
 * the sales report.
 */
export const reportSummaryRoutes: FastifyPluginCallback = (app, _options, done) => {
  const load = async (query: unknown): Promise<SummaryReport> => {
    const range = parseWith(SummaryReportQuerySchema, query, 'query');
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
    return new SummaryReportStore(app.db).report(app.locationId, range, app.clock.now());
  };

  app.get('/reports/summary', { config: { auth: { permission: 'REPORTS_VIEW' } } }, (request) =>
    load(request.query),
  );

  const params = z.object({ file: z.string() });
  app.get(
    '/reports/summary/:file',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = SummaryReportSectionSchema.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const report = await load(request.query);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${section.data}-${report.from}-to-${report.to}.csv"`,
        )
        .send(toCsv(summaryCsvRows(section.data, report)));
    },
  );
  done();
};

/** One table of the summary as CSV rows, header first. Pizza and topping counts as decimals. */
export function summaryCsvRows(section: SummaryReportSection, r: SummaryReport): CsvCell[][] {
  switch (section) {
    case 'channels':
      return [
        ['Channel', 'Orders', 'Net', 'Share %', 'Average ticket'],
        ...r.channels.map((c) => [
          CHANNEL[c.channel] ?? c.channel,
          c.orders,
          csvDollars(c.netCents),
          csvPercent(c.shareBps),
          csvDollars(c.averageCents),
        ]),
      ];
    case 'order-types':
      return [
        ['Order type', 'Orders', 'Net', 'Share %', 'Average ticket'],
        ...r.orderTypes.map((c) => [
          ORDER_TYPE[c.fulfillmentType] ?? c.fulfillmentType,
          c.orders,
          csvDollars(c.netCents),
          csvPercent(c.shareBps),
          csvDollars(c.averageCents),
        ]),
      ];
    case 'menu-groups':
      return [
        ['Menu group', 'Units', 'Units %', 'Net', 'Net %'],
        ...r.groups.map((g) => [
          g.name,
          g.units,
          csvPercent(g.unitShareBps),
          csvDollars(g.netCents),
          csvPercent(g.shareBps),
        ]),
      ];
    case 'specialties':
      return [
        ['Pizza', 'Kind', 'Size', 'Pizzas', 'Pizzas %', 'Net', 'Net %'],
        ...r.specialties.flatMap((p) => {
          const kind = p.specialty ? 'Specialty' : 'Build your own';
          return [
            [
              p.name,
              kind,
              'All sizes',
              quantityText(p.unitsTwelfths),
              csvPercent(p.unitShareBps),
              csvDollars(p.netCents),
              csvPercent(p.shareBps),
            ],
            ...p.sizes.map((s) => [
              p.name,
              kind,
              s.name,
              quantityText(s.unitsTwelfths),
              '',
              csvDollars(s.netCents),
              '',
            ]),
          ];
        }),
      ];
    case 'ingredients':
      return [
        ['Topping', 'Times', 'In a recipe', 'Added by the customer', 'Extra', 'Light', 'Removed'],
        ...r.ingredients.map((i) => [
          i.name,
          quantityText(i.timesTwelfths),
          quantityText(i.recipeTwelfths),
          quantityText(i.addedTwelfths),
          quantityText(i.extraTwelfths),
          quantityText(i.lightTwelfths),
          quantityText(i.removedTwelfths),
        ]),
      ];
    case 'items':
      return [
        ['Item', 'Size', 'Units', 'Units %', 'Gross', 'Discounts', 'Net', 'Net %'],
        ...r.items.map((p) => [
          p.itemName,
          p.variantName,
          p.quantity,
          csvPercent(p.unitShareBps),
          csvDollars(p.grossCents),
          csvDollars(p.discountCents),
          csvDollars(p.netCents),
          csvPercent(p.shareBps),
        ]),
      ];
  }
}
