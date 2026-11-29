import type {
  CustomersReport,
  OperationsReport,
  ReportComparison,
  ServiceReport,
  SummaryChange,
} from '@cassidys/contracts';
import { businessDates } from './dates';
import { compareFigure } from './summary';

const DAY_MS = 86_400_000;

/** The same number of days, ending the day before `from` (as the summary and trend use). */
export function previousRangeOf(range: { from: string; to: string }): { from: string; to: string } {
  const length = businessDates(range.from, range.to).length;
  const shift = (date: string, days: number) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
  return { from: shift(range.from, -length), to: shift(range.from, -1) };
}

/** The summary's comparison, or null when either side was not measured. */
export function compareOptional(now: number | null, before: number | null): SummaryChange | null {
  return now === null || before === null ? null : compareFigure(now, before);
}

/**
 * Wave 16 (w53): the operations report's headline figures against the days before: orders,
 * net sales and average ticket (the employee totals, which equal the sales report's),
 * discounts, cancelled orders, refunds, payments undone and No Sale presses.
 */
export function compareOperations(
  now: OperationsReport,
  before: OperationsReport,
  previous: { from: string; to: string },
): ReportComparison {
  const f = (pick: (r: OperationsReport) => number) => compareFigure(pick(now), pick(before));
  return {
    previous,
    hadPrevious: before.employeeTotals.orders > 0,
    figures: {
      orders: f((r) => r.employeeTotals.orders),
      netCents: f((r) => r.employeeTotals.netCents),
      averageCents: f((r) => r.employeeTotals.averageCents),
      discountCents: f((r) => r.discounts.totalCents),
      cancelled: f((r) => r.cancellations.count),
      refundCents: f((r) => r.refunds.cents),
      // Wave R1 (Q-128): net less the refunds given, the sales report's figure.
      netAfterRefundsCents: f(
        (r) => r.employeeTotals.netAfterRefundsCents ?? r.employeeTotals.netCents,
      ),
      undone: f((r) => r.undone.count),
      noSale: f((r) => r.noSaleCount),
    },
  };
}

/**
 * The service report's headline times against the days before: the kitchen median and 9 in
 * 10, door to door, on the road, and late deliveries; a time is null when either side had
 * nothing measured.
 */
export function compareService(
  now: ServiceReport,
  before: ServiceReport,
  previous: { from: string; to: string },
  hadPrevious: boolean,
): ReportComparison {
  const o = (pick: (r: ServiceReport) => number | null) => compareOptional(pick(now), pick(before));
  return {
    previous,
    hadPrevious,
    figures: {
      kitchenMedianSeconds: o((r) => r.kitchen.medianSeconds),
      kitchenP90Seconds: o((r) => r.kitchen.p90Seconds),
      doorMedianSeconds: o((r) => r.delivery?.doorMedianSeconds ?? null),
      roadMedianSeconds: o((r) => r.delivery?.roadMedianSeconds ?? null),
      deliveries: compareFigure(now.delivery?.deliveries ?? 0, before.delivery?.deliveries ?? 0),
      lateDeliveries: compareFigure(now.delivery?.late ?? 0, before.delivery?.late ?? 0),
    },
  };
}

/** The customer report's headline figures against the days before. */
export function compareCustomers(
  now: CustomersReport,
  before: CustomersReport,
  previous: { from: string; to: string },
): ReportComparison {
  const s = (pick: (r: CustomersReport['summary']) => number | null) =>
    compareOptional(pick(now.summary), pick(before.summary));
  return {
    previous,
    hadPrevious: before.summary.knownOrders + before.summary.otherOrders > 0,
    figures: {
      customers: s((x) => x.customers),
      newCustomers: s((x) => x.newCustomers),
      returningCustomers: s((x) => x.returningCustomers),
      repeatRateBps: s((x) => x.repeatRateBps),
      knownNetCents: s((x) => x.knownNetCents),
      knownAverageCents: s((x) => x.knownAverageCents),
    },
  };
}
