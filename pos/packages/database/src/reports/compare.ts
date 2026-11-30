import type {
  CustomersReport,
  OperationsReport,
  ReportCompareMode,
  ReportComparison,
  ServiceReport,
  SummaryChange,
} from '@cassidys/contracts';
import { businessDates } from './dates';
import { compareFigure } from './summary';

const DAY_MS = 86_400_000;
/** RPT-R56: 52 weeks, so a Friday compares with a Friday. */
const LAST_YEAR_DAYS = 364;
/** RPT-R56: how many earlier weeks the weekday comparison averages. */
export const WEEKDAY_WEEKS = 4;

interface DateRange {
  from: string;
  to: string;
}

/** The range moved by whole days (negative: earlier). */
export function shiftRange(range: DateRange, days: number): DateRange {
  const shift = (date: string) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
  return { from: shift(range.from), to: shift(range.to) };
}

/**
 * RPT-R56 (G8): the dates a range is compared with, nearest first.
 * - previous: the same number of days just before (one range).
 * - lastYear: the same dates moved back 52 weeks (364 days), so the weekdays match.
 * - weekday4: the 4 earlier periods with the same weekdays: moved back by the range's length
 *   rounded up to whole weeks (7 for up to a week, 14 for 8 to 14 days…), 1 to 4 times, so
 *   they never overlap the range or each other.
 */
export function compareRangesOf(range: DateRange, mode: ReportCompareMode): DateRange[] {
  const length = businessDates(range.from, range.to).length;
  if (mode === 'lastYear') return [shiftRange(range, -LAST_YEAR_DAYS)];
  if (mode === 'weekday4') {
    const step = Math.max(1, Math.ceil(length / 7)) * 7;
    return Array.from({ length: WEEKDAY_WEEKS }, (_, i) => shiftRange(range, -step * (i + 1)));
  }
  return [previousRangeOf(range)];
}

/** a / b rounded half away from zero, in integers (b > 0), as the reports round. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}

/** The average of some whole numbers (cents), rounded half up; 0 with none. */
export function averageHalfUp(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return roundHalfUp(
    values.reduce((s, v) => s + v, 0),
    values.length,
  );
}

/** The average of some counts in tenths (10.25 orders is 103), rounded half up; 0 with none. */
export function averageTenths(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return roundHalfUp(values.reduce((s, v) => s + v, 0) * 10, values.length);
}

/**
 * A count against an average in tenths (weekday4): `before` and `change` in whole numbers
 * (the average rounded half up) as before, the tenths beside them, and the percent taken
 * against the tenths.
 */
export function compareCountTenths(now: number, beforeTenths: number): SummaryChange {
  const before = roundHalfUp(beforeTenths, 10);
  const changeTenths = now * 10 - beforeTenths;
  return {
    now,
    before,
    change: now - before,
    changeBps:
      beforeTenths === 0 ? null : roundHalfUp(changeTenths * 10_000, Math.abs(beforeTenths)),
    beforeTenths,
    changeTenths,
  };
}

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
