import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  SummaryReportQuerySchema,
  SummaryReportSectionSchema,
  type SummaryReport,
  type SummaryReportSection,
} from '@cassidys/contracts';
import { SUMMARY_SECTION_PART, SummaryReportStore, type SummaryPart } from '@cassidys/database';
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
const DAYPART: Record<string, string> = {
  EARLY: 'Before lunch',
  LUNCH: 'Lunch',
  AFTERNOON: 'Afternoon',
  DINNER: 'Dinner',
  LATE: 'Late',
};
const DISCOUNT_KIND: Record<string, string> = {
  COUPON: 'Coupon',
  AUTOMATIC_DEAL: 'Deal',
  COMBO: 'Combo',
  MANUAL: 'Manual',
  PRICE_RULE: 'Price rule',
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
 * report does. RPT-R56: `&compare=previous|weekday4|lastYear` chooses what the figures are
 * compared with (the days just before when left out). Read only: no audit row, no idempotency key. Same range rules and errors as
 * the sales report.
 */
export const reportSummaryRoutes: FastifyPluginCallback = (app, _options, done) => {
  const load = async (query: unknown, parts?: SummaryPart[]): Promise<SummaryReport> => {
    const { compare, ...range } = parseWith(SummaryReportQuerySchema, query, 'query');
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
    return new SummaryReportStore(app.reportDb).report(
      app.locationId,
      range,
      app.clock.now(),
      parts,
      // RPT-R56: the days just before unless the query names another comparison.
      compare ?? 'previous',
    );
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
      // Only the part this file is made from: a year's CSV must not rebuild the whole report.
      const report = await load(request.query, [SUMMARY_SECTION_PART[section.data]]);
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
        // RPT-S2: Charged added at the end, so every earlier column keeps its place.
        [
          'Topping',
          'Times',
          'In a recipe',
          'Added by the customer',
          'Extra',
          'Light',
          'Removed',
          'Charged',
        ],
        ...r.ingredients.map((i) => [
          i.name,
          quantityText(i.timesTwelfths),
          quantityText(i.recipeTwelfths),
          quantityText(i.addedTwelfths),
          quantityText(i.extraTwelfths),
          quantityText(i.lightTwelfths),
          quantityText(i.removedTwelfths),
          csvDollars(i.chargedCents ?? 0),
        ]),
      ];
    // RPT-S1: SelbySoft's menu group by order type and its group sizes.
    case 'menu-group-types':
      return [
        [
          'Menu group',
          'Order type',
          'Units',
          'Units % of group',
          'Net',
          'Net % of group',
          'Average price',
        ],
        ...r.groups.flatMap((g) =>
          (g.byType ?? []).map((t) => [
            g.name,
            ORDER_TYPE[t.fulfillmentType] ?? t.fulfillmentType,
            t.units,
            csvPercent(t.unitShareBps),
            csvDollars(t.netCents),
            csvPercent(t.shareBps),
            csvDollars(t.averagePriceCents),
          ]),
        ),
      ];
    case 'menu-group-sizes':
      return [
        [
          'Menu group',
          'Size',
          'Units',
          'Units % of group',
          'Net',
          'Net % of group',
          'Average price',
        ],
        ...r.groups.flatMap((g) =>
          (g.sizes ?? []).map((s) => [
            g.name,
            s.name,
            s.units,
            csvPercent(s.unitShareBps),
            csvDollars(s.netCents),
            csvPercent(s.shareBps),
            csvDollars(s.averagePriceCents),
          ]),
        ),
      ];
    // RPT-S2: SelbySoft's ingredient report: each topping, then each other choice, by group and size.
    case 'ingredient-sizes':
    case 'choices': {
      const rows =
        section === 'ingredient-sizes'
          ? r.ingredients.map((i) => ({ kind: 'Topping', name: i.name, groups: i.groups ?? [] }))
          : (r.choices ?? []).map((c) => ({ kind: 'Choice', name: c.name, groups: c.groups }));
      return [
        ['Ingredient', 'Kind', 'Menu group', 'Size', 'Times', 'Charged'],
        ...rows.flatMap((row) =>
          row.groups.flatMap((g) =>
            g.sizes.map((s) => [
              row.name,
              row.kind,
              g.name,
              s.name,
              quantityText(s.timesTwelfths),
              csvDollars(s.chargedCents),
            ]),
          ),
        ),
      ];
    }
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
    case 'dayparts':
      return [
        ['Part of the day', 'From', 'To', 'Orders', 'Net', 'Share %', 'Average ticket'],
        ...r.dayparts.map((d) => [
          DAYPART[d.daypart] ?? d.daypart,
          d.startsAt,
          d.endsAt,
          d.orders,
          csvDollars(d.netCents),
          csvPercent(d.shareBps),
          csvDollars(d.averageCents),
        ]),
      ];
    case 'coupons':
      return [
        [
          'Coupon or discount',
          'Kind',
          'Times used',
          'Orders',
          'Discount given',
          'Net sales of those orders',
          'Average ticket with it',
          'Average ticket without it',
        ],
        ...r.coupons.map((c) => [
          c.label,
          DISCOUNT_KIND[c.kind] ?? c.kind,
          c.uses,
          c.orders,
          csvDollars(c.discountCents),
          csvDollars(c.netCents),
          csvDollars(c.averageCents),
          c.averageWithoutCents === null ? '' : csvDollars(c.averageWithoutCents),
        ]),
      ];
  }
}
