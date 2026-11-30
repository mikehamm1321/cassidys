import { sql, type Transaction } from 'kysely';
import {
  EXCEPTION_KIND_LABELS,
  EXCEPTIONS_FLAG_MEDIAN_MULTIPLE,
  OVERVIEW_LABOR_MAX_DAYS,
  OverviewReportSchema,
  type ExceptionKind,
  type ExceptionsReport,
  type OverviewItem,
  type OverviewLabor,
  type OverviewReport,
  type SummaryFigures,
} from '@cassidys/contracts';
import { cents, formatCents, type LaborPolicy } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { lateDeliveryMinutes } from '../store-settings';
import { previousRangeOf } from './compare';
import { businessDates } from './dates';
import { ExceptionsReportStore } from './exceptions';
import { LaborDetailStore, laborTargetBps } from './labor-detail';
import { ServiceReportStore } from './service';
import { compareFigure, SummaryReportStore } from './summary';

type Trx = Transaction<Database>;
interface Range {
  from: string;
  to: string;
}

/**
 * The fixed thresholds of the "Needs a look" rules, in one place (RPT-O card, 2026-11-29).
 * The labor target and the late-delivery minutes are the owner's settings
 * (`locations.settings.reportTargets`, Q-129 and Q-130); everything else is here. Each rule
 * fires only when its figure is strictly past the threshold, except the rise rules, which
 * fire at a rise of 50% or more (a "rise by 50%" is met at exactly 50%).
 */
export const NEEDS_A_LOOK_THRESHOLDS = {
  /** Late deliveries above 10% of deliveries. */
  lateShareBps: 1_000,
  /** The kitchen's 9-in-10 time over 25 minutes. */
  kitchenP90Seconds: 25 * 60,
  /** Discounts above 10% of gross sales. */
  discountShareBps: 1_000,
  /** Refunds, or cancels after the sale, up by 50% or more on the days before... */
  exceptionRiseBps: 5_000,
  /** ...and at least this many in the dates. */
  exceptionMinCount: 3,
  /** Net sales down more than 15% on the days before. */
  netDropBps: 1_500,
} as const;

/** How many hours the labor-hours item names before "and N more". */
const HOURS_NAMED = 6;

/**
 * The figures the rules compare, each as a report gives it. Nothing here is worked out by
 * the rules: they compare and say what they found.
 */
export interface NeedsALookInput {
  /** Days in the range, for "the day before" or "the 7 days before". */
  days: number;
  summary: { figures: SummaryFigures; hadPreviousSales: boolean };
  /** Null when the dates had no delivery orders. */
  late: {
    deliveries: number;
    late: number;
    lateBps: number | null;
    thresholdMinutes: number;
  } | null;
  kitchen: { p90Seconds: number | null };
  exceptions: {
    refunds: { now: number; before: number };
    cancelledAfterSale: { now: number; before: number };
    /** Employees and kinds the exceptions report marks "above usual". */
    aboveUsual: {
      employeeId: string;
      name: string;
      kind: ExceptionKind;
      count: number;
      ratePer100Hundredths: number;
      medianPer100Hundredths: number;
    }[];
  };
  /** The owner's only, and only when measured; absent otherwise. */
  labor?: {
    laborBps: number | null;
    targetBps: number;
    slots: { start: string; end: string; laborBps: number | null }[];
  };
}

/** a / b rounded half away from zero (a ≥ 0, b > 0). */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(a / b);
  return 2 * (a - q * b) >= b ? q + 1 : q;
}

/** Basis points as a percent, exactly: 2600 "26%", 2601 "26.01%", 2610 "26.1%". */
function pct(bps: number): string {
  const size = Math.abs(bps);
  const fraction = String(size % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return `${bps < 0 ? '-' : ''}${String(Math.floor(size / 100))}${fraction === '' ? '' : `.${fraction}`}%`;
}

/** Seconds as "27 minutes" or "25 min 01 s". */
function duration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${String(m)} minutes` : `${String(m)} min ${String(s).padStart(2, '0')} s`;
}

const dollars = (c: number) => formatCents(cents(c));
const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

/**
 * The "Needs a look" list: each fixed rule, in order, that its figure meets. A rule whose
 * figure the reports did not measure (no sales, no deliveries, nothing timed, nothing before
 * to compare with) does not fire.
 */
export function needsALook(input: NeedsALookInput): OverviewItem[] {
  const T = NEEDS_A_LOOK_THRESHOLDS;
  const before = input.days === 1 ? 'the day before' : `the ${String(input.days)} days before`;
  const items: OverviewItem[] = [];
  const bps = (value: number) => ({ value, unit: 'BPS' as const });
  const count = (value: number) => ({ value, unit: 'COUNT' as const });

  const labor = input.labor;
  if (labor !== undefined) {
    if (labor.laborBps !== null && labor.laborBps > labor.targetBps)
      items.push({
        rule: 'labor-above-target',
        key: 'labor-above-target',
        sentence: `Labor was ${pct(labor.laborBps)} of net sales, above the ${pct(labor.targetBps)} target.`,
        figure: bps(labor.laborBps),
        threshold: bps(labor.targetBps),
        tab: 'labor',
      });
    const over = labor.slots.filter(
      (s): s is typeof s & { laborBps: number } =>
        s.laborBps !== null && s.laborBps > labor.targetBps,
    );
    if (over.length > 0) {
      const named = over
        .slice(0, HOURS_NAMED)
        .map((s) => `${s.start} to ${s.end} (${pct(s.laborBps)})`)
        .join(', ');
      const more =
        over.length > HOURS_NAMED ? `, and ${String(over.length - HOURS_NAMED)} more` : '';
      items.push({
        rule: 'labor-hours-above-target',
        key: 'labor-hours-above-target',
        sentence: `Labor was above the ${pct(labor.targetBps)} target in ${plural(over.length, 'hour', 'hours')} of the day: ${named}${more}.`,
        figure: count(over.length),
        threshold: bps(labor.targetBps),
        tab: 'labor',
      });
    }
  }

  const late = input.late;
  if (late !== null && late.lateBps !== null && late.lateBps > T.lateShareBps)
    items.push({
      rule: 'late-deliveries',
      key: 'late-deliveries',
      sentence: `${String(late.late)} of ${plural(late.deliveries, 'delivery', 'deliveries')} (${pct(late.lateBps)}) took over ${String(late.thresholdMinutes)} minutes from sent to delivered, above ${pct(T.lateShareBps)}.`,
      figure: bps(late.lateBps),
      threshold: bps(T.lateShareBps),
      tab: 'delivery',
    });

  const p90 = input.kitchen.p90Seconds;
  if (p90 !== null && p90 > T.kitchenP90Seconds)
    items.push({
      rule: 'kitchen-slow',
      key: 'kitchen-slow',
      sentence: `9 in 10 orders were ready within ${duration(p90)} of being sent, over ${duration(T.kitchenP90Seconds)}.`,
      figure: { value: p90, unit: 'SECONDS' },
      threshold: { value: T.kitchenP90Seconds, unit: 'SECONDS' },
      tab: 'kitchen',
    });

  const f = input.summary.figures;
  const gross = f.grossCents.now;
  if (gross > 0 && f.discountCents.now >= 0) {
    const share = roundHalfUp(f.discountCents.now * 10_000, gross);
    if (share > T.discountShareBps)
      items.push({
        rule: 'discounts-high',
        key: 'discounts-high',
        sentence: `Discounts were ${dollars(f.discountCents.now)}, ${pct(share)} of gross sales (${dollars(gross)}), above ${pct(T.discountShareBps)}.`,
        figure: bps(share),
        threshold: bps(T.discountShareBps),
        tab: 'money',
      });
  }

  const rise = (
    rule: 'refunds-up' | 'cancelled-after-sale-up',
    what: string,
    c: { now: number; before: number },
  ) => {
    // At least 3, and now ≥ before × (1 + 50%), compared exactly in whole numbers.
    const least = Math.max(
      T.exceptionMinCount,
      Math.ceil((c.before * (10_000 + T.exceptionRiseBps)) / 10_000),
    );
    if (c.now < least) return;
    const change = compareFigure(c.now, c.before);
    items.push({
      rule,
      key: rule,
      sentence:
        change.changeBps === null
          ? `${String(c.now)} ${what}, against none ${before}.`
          : `${String(c.now)} ${what}, up ${pct(change.changeBps)} from ${String(c.before)} ${before}.`,
      figure: count(c.now),
      // The fewest that fire: at least 3, and at least 50% more than before.
      threshold: count(least),
      tab: 'loss',
    });
  };
  rise('refunds-up', 'refunds', input.exceptions.refunds);
  rise(
    'cancelled-after-sale-up',
    'orders cancelled after the sale',
    input.exceptions.cancelledAfterSale,
  );

  for (const e of input.exceptions.aboveUsual) {
    const per100 = (h: number) =>
      `${String(Math.floor(h / 100))}.${String(h % 100).padStart(2, '0')}`;
    items.push({
      rule: 'exception-above-usual',
      key: `exception-above-usual:${e.employeeId}:${e.kind}`,
      sentence: `To review: ${e.name}, ${EXCEPTION_KIND_LABELS[e.kind]}, ${plural(e.count, 'time', 'times')} (${per100(e.ratePer100Hundredths)} per 100 orders), at least twice the shop's usual ${per100(e.medianPer100Hundredths)}.`,
      figure: { value: e.ratePer100Hundredths, unit: 'PER_100_ORDERS_HUNDREDTHS' },
      threshold: {
        value: e.medianPer100Hundredths * EXCEPTIONS_FLAG_MEDIAN_MULTIPLE,
        unit: 'PER_100_ORDERS_HUNDREDTHS',
      },
      tab: 'loss',
    });
  }

  const net = f.netCents;
  if (input.summary.hadPreviousSales && net.changeBps !== null && net.changeBps < -T.netDropBps)
    items.push({
      rule: 'net-sales-down',
      key: 'net-sales-down',
      sentence: `Net sales were ${dollars(net.now)}, down ${pct(-net.changeBps)} from ${dollars(net.before)} ${before}.`,
      figure: bps(net.changeBps),
      threshold: bps(-T.netDropBps),
      tab: 'sales',
    });

  return items;
}

/**
 * The open repeatable-read, read-only transaction, handed to a report store as its `Db`, so
 * the store's own `transaction()...execute(read)` runs `read` inside this one: every report
 * the Overview calls sees the same snapshot. Everything else on it is the transaction's own.
 * (The stores open their own snapshot and have no method that takes one; this avoids
 * changing them. A store method that takes a transaction would be the plainer way.)
 */
export function sharedSnapshot(trx: Trx): Db {
  const builder: Record<string, unknown> = {};
  const chain = new Proxy(builder, {
    get(_target, prop) {
      if (prop === 'execute') return <T>(read: (t: Trx) => Promise<T>) => read(trx);
      // setIsolationLevel, setAccessMode: the outer transaction already has both.
      return () => chain;
    },
  });
  return new Proxy(trx, {
    get(target, prop) {
      if (prop === 'transaction') return () => chain;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Deliveries and the late ones over `thresholdSeconds` door to door, counted from exactly the
 * rows the service report times (`ServiceReportStore`: counted orders of type delivery, each
 * delivered stop of a run, door to door from the order's first OrderFired to the stop's
 * delivered time, a step out of order not measured). The service report counts late only at
 * 45 minutes; this is its count at any threshold (a test holds the two equal at 45).
 */
export async function lateDeliveryCounts(
  trx: Trx,
  locationId: string,
  range: Range,
  thresholdSeconds: number,
): Promise<{ deliveries: number; late: number }> {
  const [row] = (
    await sql<{ deliveries: number; late: number }>`
      WITH c AS (
        SELECT o.id, o.fulfillment_type
        FROM orders o
        WHERE o.location_id = ${locationId}
          AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
          AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
      ), ev AS (
        SELECT e.order_id, min(e.occurred_at) FILTER (WHERE e.type = 'OrderFired') AS fired
        FROM order_events e JOIN c ON c.id = e.order_id
        WHERE e.location_id = ${locationId} AND e.type = 'OrderFired'
        GROUP BY e.order_id
      ), t AS (
        SELECT c.id, c.fulfillment_type AS type, ev.fired
        FROM c LEFT JOIN ev ON ev.order_id = c.id
      ), d AS (
        SELECT CASE WHEN s.delivered_at >= t.fired
                 THEN extract(epoch FROM s.delivered_at - t.fired)::float8 END AS door
        FROM t
        JOIN delivery_run_stops s ON s.order_id = t.id AND s.location_id = ${locationId}
          AND s.delivered_at IS NOT NULL
        JOIN delivery_runs r ON r.id = s.run_id AND r.location_id = ${locationId}
        WHERE t.type = 'DELIVERY'
      )
      SELECT count(*)::int AS deliveries,
             count(*) FILTER (WHERE door > ${thresholdSeconds})::int AS late
      FROM d`.execute(trx)
  ).rows;
  return { deliveries: row?.deliveries ?? 0, late: row?.late ?? 0 };
}

/** The exceptions report's count of a kind. */
const kindCount = (r: ExceptionsReport, kind: ExceptionKind) =>
  r.totals.find((t) => t.kind === kind)?.count ?? 0;

/**
 * RPT-O: the Overview (G9). Read only: one repeatable-read, read-only snapshot in which the
 * summary, service, exceptions and (for the owner) labor hourly stores run as they are. The
 * figures are theirs; the late count is the service report's rows at the setting's minutes.
 */
export class OverviewReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: Range,
    options: {
      generatedAt: Date;
      /** The caller holds PAY_RATES_MANAGE (Q-45): only then are the labor parts read. */
      includeLabor: boolean;
      /** The time clock's policy, as the labor reports build it. */
      policy: LaborPolicy;
    },
  ): Promise<OverviewReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, options));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: Range,
    options: { generatedAt: Date; includeLabor: boolean; policy: LaborPolicy },
  ): Promise<OverviewReport> {
    const shared = sharedSnapshot(trx);
    const now = options.generatedAt;
    const previous = previousRangeOf(range);
    const days = businessDates(range.from, range.to).length;
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'settings'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const thresholdMinutes = lateDeliveryMinutes(location.settings);

    const summary = await new SummaryReportStore(shared).report(locationId, range, now, [
      'figures',
    ]);
    const service = await new ServiceReportStore(shared).report(locationId, range, now);
    const exceptions = new ExceptionsReportStore(shared);
    const exNow = await exceptions.report(locationId, range, now);
    const exBefore = await exceptions.report(locationId, previous, now);

    const counts = await lateDeliveryCounts(trx, locationId, range, thresholdMinutes * 60);
    const countsBefore = await lateDeliveryCounts(trx, locationId, previous, thresholdMinutes * 60);
    const lateDeliveries =
      service.delivery === null
        ? null
        : {
            thresholdMinutes,
            deliveries: counts.deliveries,
            late: counts.late,
            lateBps:
              counts.deliveries === 0 ? null : roundHalfUp(counts.late * 10_000, counts.deliveries),
            change: compareFigure(counts.late, countsBefore.late),
          };

    let labor: OverviewLabor | undefined;
    let laborInput: NeedsALookInput['labor'];
    if (options.includeLabor) {
      if (days > OVERVIEW_LABOR_MAX_DAYS) {
        labor = {
          status: 'RANGE_TOO_LONG',
          maxDays: OVERVIEW_LABOR_MAX_DAYS,
          targetBps: laborTargetBps(location.settings),
        };
      } else {
        const hourly = await new LaborDetailStore(shared).hourly(locationId, {
          from: range.from,
          to: range.to,
          stepMinutes: 60,
          policy: options.policy,
          now,
        });
        labor = {
          status: 'MEASURED',
          laborBps: hourly.totals.laborBps,
          targetBps: hourly.laborTargetBps,
          missingRates: hourly.missingRates,
          openShifts: hourly.openShifts.length,
        };
        laborInput = {
          laborBps: hourly.totals.laborBps,
          targetBps: hourly.laborTargetBps,
          slots: hourly.slots.map((s) => ({ start: s.start, end: s.end, laborBps: s.laborBps })),
        };
      }
    }

    const median = new Map(exNow.medians.map((m) => [m.kind, m.medianPer100Hundredths]));
    const items = needsALook({
      days,
      summary: { figures: summary.figures, hadPreviousSales: summary.hadPreviousSales },
      late: lateDeliveries,
      kitchen: { p90Seconds: service.kitchen.p90Seconds },
      exceptions: {
        refunds: { now: kindCount(exNow, 'REFUND'), before: kindCount(exBefore, 'REFUND') },
        cancelledAfterSale: {
          now: kindCount(exNow, 'CANCELLED_AFTER_SALE'),
          before: kindCount(exBefore, 'CANCELLED_AFTER_SALE'),
        },
        aboveUsual: exNow.employees.flatMap((e) =>
          e.kind !== 'EMPLOYEE'
            ? []
            : e.kinds
                .filter((k) => k.aboveUsual && k.ratePer100Hundredths !== null)
                .map((k) => ({
                  employeeId: e.id,
                  name: e.name,
                  kind: k.kind,
                  count: k.count,
                  ratePer100Hundredths: k.ratePer100Hundredths ?? 0,
                  medianPer100Hundredths: median.get(k.kind) ?? 0,
                })),
        ),
      },
      ...(laborInput === undefined ? {} : { labor: laborInput }),
    });

    return OverviewReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: location.timezone,
      generatedAt: now.toISOString(),
      previous: summary.previous,
      hadPreviousSales: summary.hadPreviousSales,
      netSales: summary.figures.netCents,
      orders: summary.figures.orders,
      averageTicket: summary.figures.averageTicketCents,
      lateDeliveries,
      kitchen: {
        orders: service.kitchen.orders,
        p90Seconds: service.kitchen.p90Seconds,
        change: service.comparison?.figures['kitchenP90Seconds'] ?? null,
      },
      ...(labor === undefined ? {} : { labor }),
      needsALook: items,
    });
  }
}
