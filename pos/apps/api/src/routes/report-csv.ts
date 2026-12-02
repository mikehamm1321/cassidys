import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  CustomersReport,
  OperationsReport,
  OperationsTender,
  ServiceReport,
  TrendReport,
} from '@cassidys/contracts';
import { csvDollars, csvPercent, toCsv, type CsvCell } from '@cassidys/domain';
import { ApiError, parseWith } from '../errors';

/**
 * Wave 16 (w53): CSV downloads for the trend, operations, service and customer reports, as
 * the sales report and the business summary have them: GET /v1/reports/<report>/<file>.csv
 * with the same dates, permission and range rules as the report itself (the route's own
 * `load`, which also makes the customer report's CUSTOMER_VIEW check). Money in dollars,
 * shares in percent, times in minutes with one decimal; a text cell that would start a
 * formula gets the CSV guard's apostrophe.
 */
export function csvRoute<S extends string, R extends { from: string; to: string }>(
  app: FastifyInstance,
  report: string,
  sections: readonly [S, ...S[]],
  load: (request: FastifyRequest) => Promise<R>,
  rows: (section: S, r: R) => CsvCell[][],
): void {
  const Section = z.enum(sections);
  const params = z.object({ file: z.string() });
  app.get(
    `/reports/${report}/:file`,
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request, reply) => {
      const { file } = parseWith(params, request.params, 'params');
      const section = Section.safeParse(file.replace(/\.csv$/, ''));
      if (!file.endsWith('.csv') || !section.success) throw ApiError.notFound('Report');
      const r = await load(request);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${report}-${section.data}-${r.from}-to-${r.to}.csv"`,
        )
        .send(toCsv(rows(section.data, r)));
    },
  );
}

const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TYPE: Record<string, string> = {
  PICKUP: 'Pickup',
  DELIVERY: 'Delivery',
  DINE_IN: 'Dine-in',
  CATERING: 'Catering',
};
/** Every tender has words: a new one fails the type check until it is named here. */
const TENDER: Record<OperationsTender, string> = {
  CASH: 'Cash',
  CREDIT: 'Credit',
  ONLINE: 'Online',
  CUSTOMER_CREDIT: 'Customer credit',
  CARD_READER: 'Card reader',
};
const hourText = (hour: number) => `${String(hour).padStart(2, '0')}:00`;
/** Whole seconds as minutes with one decimal, blank when not measured. */
const minutes = (seconds: number | null) =>
  seconds === null ? '' : (Math.round(seconds / 6) / 10).toFixed(1);
const hundredths = (h: number) => (h / 100).toFixed(2);

export const TREND_CSV = ['days', 'categories', 'sizes', 'toppings', 'busy'] as const;
export function trendCsvRows(section: (typeof TREND_CSV)[number], r: TrendReport): CsvCell[][] {
  switch (section) {
    case 'days':
      return [
        [
          'Date',
          'Orders',
          'Net',
          'Date before',
          'Orders before',
          'Net before',
          // Wave R1 (Q-128): appended, so the columns before keep their places.
          'Refunds',
          'Net after refunds',
          'Refunds before',
          'Net after refunds before',
        ],
        ...r.days.map((d, i) => {
          const b = r.previous.days[i];
          return [
            d.date,
            d.orders,
            csvDollars(d.netCents),
            b?.date ?? '',
            b?.orders ?? '',
            b === undefined ? '' : csvDollars(b.netCents),
            csvDollars(d.refundCents ?? 0),
            csvDollars(d.netAfterRefundsCents ?? d.netCents),
            b === undefined ? '' : csvDollars(b.refundCents ?? 0),
            b === undefined ? '' : csvDollars(b.netAfterRefundsCents ?? b.netCents),
          ];
        }),
      ];
    case 'categories':
      return [
        ['Menu category', 'Quantity', 'Net', 'Share %'],
        ...r.categories.map((c) => [
          c.name,
          c.quantity,
          csvDollars(c.netCents),
          csvPercent(c.shareBps),
        ]),
      ];
    case 'sizes':
      return [
        ['Pizza size', 'Quantity', 'Net', 'Share %'],
        ...r.sizes.map((s) => [s.name, s.quantity, csvDollars(s.netCents), csvPercent(s.shareBps)]),
      ];
    case 'toppings':
      return [
        ['Topping', 'Times', 'In a recipe', 'Charged'],
        ...r.toppings.map((t) => [
          t.name,
          hundredths(t.timesHundredths),
          hundredths(t.includedHundredths),
          csvDollars(t.chargedCents),
        ]),
      ];
    case 'busy':
      return [
        ['Weekday', 'Hour', 'Orders', 'Net'],
        ...r.busy.map((b) => [
          WEEKDAY[b.weekday] ?? String(b.weekday),
          hourText(b.hour),
          b.orders,
          csvDollars(b.netCents),
        ]),
      ];
  }
}

export const OPERATIONS_CSV = ['employees', 'tenders'] as const;
export function operationsCsvRows(
  section: (typeof OPERATIONS_CSV)[number],
  r: OperationsReport,
): CsvCell[][] {
  switch (section) {
    case 'employees':
      return [
        [
          'Employee',
          'Orders',
          'Net',
          'Average ticket',
          'Discounts',
          'Discounts given',
          'Cancelled',
          'Cancelled amount',
          'Payments undone',
          'Undone amount',
          'Refunds',
          'Refunded',
          'No Sale',
          // Wave R1 (Q-128): appended, so the columns before keep their places.
          'Net after refunds',
        ],
        ...r.employees.map((e) => [
          e.name,
          e.orders,
          csvDollars(e.netCents),
          csvDollars(e.averageCents),
          e.discountCount,
          csvDollars(e.discountCents),
          e.cancelledCount,
          csvDollars(e.cancelledCents),
          e.undoneCount,
          csvDollars(e.undoneCents),
          e.refundCount,
          csvDollars(e.refundCents),
          e.noSaleCount,
          csvDollars(e.netAfterRefundsCents ?? e.netCents - e.refundCents),
        ]),
      ];
    case 'tenders':
      return [
        ['Paid by', 'Payments', 'Amount', 'Share %'],
        ...r.tenders.rows.map((t) => [
          TENDER[t.tender],
          t.count,
          csvDollars(t.cents),
          csvPercent(t.shareBps),
        ]),
      ];
  }
}

export const SERVICE_CSV = ['kitchen', 'drivers'] as const;
export function serviceCsvRows(
  section: (typeof SERVICE_CSV)[number],
  r: ServiceReport,
): CsvCell[][] {
  switch (section) {
    case 'kitchen': {
      const k = r.kitchen;
      return [
        ['Orders', 'Group', 'Measured', 'Median (min)', '9 in 10 within (min)', 'Not measured'],
        [
          'All',
          'All orders',
          k.orders,
          minutes(k.medianSeconds),
          minutes(k.p90Seconds),
          k.notMeasured,
        ],
        ...k.byType.map((t) => [
          'By order type',
          TYPE[t.type] ?? t.type,
          t.orders,
          minutes(t.medianSeconds),
          minutes(t.p90Seconds),
          t.notMeasured,
        ]),
        ...k.byHour.map((h) => [
          'By hour sent',
          hourText(h.hour),
          h.orders,
          minutes(h.medianSeconds),
          minutes(h.p90Seconds),
          '',
        ]),
      ];
    }
    case 'drivers':
      return [
        ['Driver', 'Deliveries', 'On the road median (min)', 'Door to door median (min)'],
        ...r.drivers.map((d) => [
          d.name,
          d.deliveries,
          minutes(d.roadMedianSeconds),
          minutes(d.doorMedianSeconds),
        ]),
      ];
  }
}

export const CUSTOMERS_CSV = ['top', 'lapsed'] as const;
/** Names only, as the report shows them: never a phone, an address or a note. */
export function customersCsvRows(
  section: (typeof CUSTOMERS_CSV)[number],
  r: CustomersReport,
): CsvCell[][] {
  switch (section) {
    case 'top':
      return [
        ['Customer', 'Orders', 'Net', 'Last order'],
        ...r.top.map((c) => [c.name, c.orders, csvDollars(c.netCents), c.lastOrderDate]),
      ];
    case 'lapsed':
      return [
        ['Customer', 'Orders in the 90 days before', 'Last order'],
        ...(r.lapsed?.customers ?? []).map((c) => [c.name, c.ordersBefore, c.lastOrderDate]),
      ];
  }
}
