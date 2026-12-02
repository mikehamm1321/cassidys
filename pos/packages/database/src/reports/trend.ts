import { sql, type Transaction } from 'kysely';
import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  TrendReportSchema,
  type MenuDocument,
  type ReportCompare,
  type ReportCompareMode,
  type TrendCategory,
  type TrendDay,
  type TrendRange,
  type TrendReport,
  type TrendSize,
  type TrendTotals,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { countedOrder, refundsByDay, refundsGiven, reportLocation, reportWindow } from './counted';
import { businessDates } from './dates';
import { averageHalfUp, averageTenths, compareRangesOf } from './compare';
import { ToppingTally } from './toppings';

/** The one topping count, shared with the business summary. */
export { ToppingTally };

type Trx = Transaction<Database>;
type MenuNames = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups' | 'categories'>;

/** How many toppings the report lists. */
const TOP_TOPPINGS = 20;
const DAY_MS = 86_400_000;
/** RPT-R56: the rolling average's days (the day and the 6 before it). */
const ROLLING_DAYS = 7;
/** RPT-R56: the shortest range that carries the rolling average. */
export const ROLLING_MIN_RANGE = 14;

/** One business date's counted orders and the refunds given on it. */
interface DayFigures {
  orders: number;
  gross: number;
  discount: number;
  refundCount: number;
  refundCents: number;
}
const NO_DAY: DayFigures = { orders: 0, gross: 0, discount: 0, refundCount: 0, refundCents: 0 };

/**
 * Wave 10 trend report: day-by-day sales against the same number of days just before, sales
 * by menu category and pizza size, the most ordered pizza toppings, and orders by weekday
 * and hour. Strictly read-only, in one repeatable-read snapshot so its parts agree.
 *
 * Counted exactly as `SalesReportStore` counts (business date in range, not a draft, not
 * cancelled); a line's net is its total minus its share of discounts, as in the product
 * mix, so the categories add up to the net sales. An order line carries no category of its
 * own: it comes from the menu version the order was priced on (`orders.menu_version_id`).
 */
export class TrendReportStore {
  constructor(private readonly db: Db) {}

  /** `compare` (RPT-R56) is what `previous` is: the days just before by default. */
  async report(
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
    compare: ReportCompareMode = 'previous',
  ): Promise<TrendReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt, compare));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
    mode: ReportCompareMode,
  ): Promise<TrendReport> {
    const location = await reportLocation(trx, locationId);
    const timeZone = location.timezone;

    /**
     * Counted orders per business date, and the refunds given on each (wave R1, Q-128: on
     * the day each was given, as the sales report counts them).
     */
    const daily = async (span: { from: string; to: string }): Promise<Map<string, DayFigures>> => {
      const out = new Map<string, DayFigures>();
      const rows = (
        await sql<{ date: string; orders: string; gross: string; discount: string }>`
          SELECT o.business_date::text AS date, count(*) AS orders,
                 sum(o.subtotal_cents) AS gross, sum(o.discount_cents) AS discount
          FROM orders o
          WHERE ${countedOrder('o', locationId, span)}
          GROUP BY o.business_date`.execute(trx)
      ).rows;
      for (const r of rows)
        out.set(r.date, {
          ...NO_DAY,
          orders: n(r.orders),
          gross: n(r.gross),
          discount: n(r.discount),
        });
      const refunds = refundsByDay(
        await refundsGiven(trx, locationId, span, reportWindow(location, span, generatedAt)),
      );
      for (const [date, refund] of refunds) {
        const day = out.get(date) ?? { ...NO_DAY };
        day.refundCount = refund.count;
        day.refundCents = refund.cents;
        out.set(date, day);
      }
      return out;
    };
    const rangeOf = (r: { from: string; to: string }, byDate: Map<string, DayFigures>) => {
      const totals: TrendTotals = {
        orders: 0,
        grossCents: 0,
        discountCents: 0,
        netCents: 0,
        refundCount: 0,
        refundCents: 0,
        netAfterRefundsCents: 0,
      };
      const days: TrendDay[] = businessDates(r.from, r.to).map((date) => {
        const d = byDate.get(date) ?? NO_DAY;
        totals.orders += d.orders;
        totals.grossCents += d.gross;
        totals.discountCents += d.discount;
        totals.netCents += d.gross - d.discount;
        totals.refundCount = (totals.refundCount ?? 0) + d.refundCount;
        totals.refundCents = (totals.refundCents ?? 0) + d.refundCents;
        totals.netAfterRefundsCents = totals.netCents - totals.refundCents;
        return {
          date,
          orders: d.orders,
          netCents: d.gross - d.discount,
          refundCount: d.refundCount,
          refundCents: d.refundCents,
          netAfterRefundsCents: d.gross - d.discount - d.refundCents,
        };
      });
      return { from: r.from, to: r.to, totals, days };
    };

    // The chosen dates, with the 6 days before them for the rolling average (RPT-R56), which
    // a range of 14 days or more carries (a shorter one has too few days to show a line).
    const currentDays = await daily({ from: addDays(range.from, 1 - ROLLING_DAYS), to: range.to });
    const current = rangeOf(range, currentDays);
    const rolling = current.days.length >= ROLLING_MIN_RANGE;
    for (const day of rolling ? current.days : []) {
      let sum = 0;
      for (let back = 0; back < ROLLING_DAYS; back += 1) {
        const d = currentDays.get(addDays(day.date, -back)) ?? NO_DAY;
        sum += d.gross - d.discount;
      }
      day.rolling7NetCents = roundHalfUp(sum, ROLLING_DAYS);
    }

    // RPT-R56: the dates compared with, nearest first.
    const ranges = compareRangesOf(range, mode);
    const earlier: TrendRange[] = [];
    for (const r of ranges) earlier.push(rangeOf(r, await daily(r)));
    const hadSales = earlier.map((e) => e.totals.orders > 0);
    let previous: TrendRange;
    let used: number;
    if (mode === 'weekday4') {
      // A week with no counted orders is left out of the average (the shop was shut).
      const weeks = earlier.filter((e) => e.totals.orders > 0);
      previous = averagedRange(ranges[0] ?? range, weeks);
      used = weeks.length;
    } else {
      previous = earlier[0] ?? rangeOf(range, new Map());
      used = 1;
    }
    const compare: ReportCompare = {
      mode,
      ranges: ranges.map((r, i) => ({ from: r.from, to: r.to, hadSales: hadSales[i] ?? false })),
      used,
    };

    const counted = sql`
      SELECT o.id, o.menu_version_id, o.subtotal_cents, o.discount_cents
      FROM orders o
      WHERE ${countedOrder('o', locationId, range)}`;

    const menus = new MenuCache(trx);

    // Categories and sizes, from the same order lines as the product mix.
    const lineGroups = (
      await sql<{
        menuVersionId: string;
        itemId: string;
        variantName: string;
        quantity: string;
        net: string;
      }>`
        WITH c AS (${counted})
        SELECT c.menu_version_id AS "menuVersionId", l.menu_item_id AS "itemId",
               l.variant_name AS "variantName", sum(l.quantity) AS quantity,
               sum(l.extended_cents - l.discount_cents) AS net
        FROM c JOIN order_lines l ON l.order_id = c.id
        GROUP BY 1, 2, 3`.execute(trx)
    ).rows;
    const categoryAcc = new Map<
      string,
      { categoryId: string | null; name: string; version: number; quantity: number; net: number }
    >();
    const sizeAcc = new Map<string, { quantity: number; net: number }>();
    let pizzaNet = 0;
    for (const g of lineGroups) {
      const menu = await menus.get(g.menuVersionId);
      const item = menu.doc.items.find((i) => i.id === g.itemId);
      const category =
        item === undefined ? undefined : menu.doc.categories.find((c) => c.id === item.categoryId);
      const key = category?.id ?? '';
      const seen = categoryAcc.get(key);
      const quantity = n(g.quantity);
      const net = n(g.net);
      if (seen === undefined)
        categoryAcc.set(key, {
          categoryId: category?.id ?? null,
          name: category?.name ?? 'Other',
          version: menu.version,
          quantity,
          net,
        });
      else {
        seen.quantity += quantity;
        seen.net += net;
        // The name from the newest menu, so a renamed category shows its current name.
        if (category !== undefined && menu.version > seen.version) {
          seen.name = category.name;
          seen.version = menu.version;
        }
      }
      if (item?.kind === 'PIZZA') {
        const size = sizeAcc.get(g.variantName) ?? { quantity: 0, net: 0 };
        size.quantity += quantity;
        size.net += net;
        sizeAcc.set(g.variantName, size);
        pizzaNet += net;
      }
    }
    const share = (part: number, whole: number) =>
      whole === 0 ? 0 : roundHalfUp(part * 10_000, whole);
    const categories: TrendCategory[] = [...categoryAcc.values()]
      .map((c) => ({
        categoryId: c.categoryId,
        name: c.name,
        quantity: c.quantity,
        netCents: c.net,
        shareBps: share(c.net, current.totals.netCents),
      }))
      .sort((a, b) => b.netCents - a.netCents || a.name.localeCompare(b.name));
    const sizes: TrendSize[] = [...sizeAcc.entries()]
      .map(([name, s]) => ({
        name,
        quantity: s.quantity,
        netCents: s.net,
        shareBps: share(s.net, pizzaNet),
      }))
      .sort((a, b) => b.netCents - a.netCents || a.name.localeCompare(b.name));

    // Toppings need each order's cart (a split pizza's sections and what was taken off) and
    // its priced lines: the newest revision's snapshot, as the ProfitPlus export reads it.
    // One business day at a time, so a long range never holds every order at once.
    const tally = new ToppingTally();
    for (const date of businessDates(range.from, range.to)) {
      const found = (
        await sql<{ menuVersionId: string; snapshot: unknown }>`
          SELECT o.menu_version_id AS "menuVersionId", r.snapshot
          FROM orders o
          CROSS JOIN LATERAL (
            SELECT snapshot FROM order_revisions
            WHERE order_id = o.id ORDER BY revision DESC LIMIT 1
          ) r
          WHERE ${countedOrder('o', locationId, { from: date, to: date })}
          ORDER BY o.id`.execute(trx)
      ).rows;
      for (const row of found) {
        const snapshot = OrderSnapshotSchema.parse(row.snapshot);
        if (!snapshot.quote.ok) continue; // A sent order is always priced; defensive.
        const menu = await menus.get(row.menuVersionId);
        tally.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
      }
    }

    // Busy times: the hour found exactly as the sales report's hourly section finds it.
    const busy = (
      await sql<{ weekday: number; hour: number; orders: string; net: string }>`
        WITH c AS (${counted}),
        sent AS (
          SELECT e.order_id, min(e.occurred_at) AS at
          FROM order_events e JOIN c ON c.id = e.order_id
          WHERE e.type = 'OrderSubmitted'
          GROUP BY e.order_id
        )
        SELECT extract(dow FROM sent.at AT TIME ZONE ${timeZone})::int AS weekday,
               extract(hour FROM sent.at AT TIME ZONE ${timeZone})::int AS hour,
               count(*) AS orders,
               sum(c.subtotal_cents - c.discount_cents) AS net
        FROM c JOIN sent ON sent.order_id = c.id
        GROUP BY 1, 2
        ORDER BY 1, 2`.execute(trx)
    ).rows.map((r) => ({
      weekday: r.weekday,
      hour: r.hour,
      orders: n(r.orders),
      netCents: n(r.net),
    }));

    return TrendReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: generatedAt.toISOString(),
      totals: current.totals,
      days: current.days,
      previous,
      compare,
      categories,
      sizes,
      toppings: tally.top(TOP_TOPPINGS),
      busy,
    });
  }
}

/**
 * RPT-R56 (weekday4): the weeks used, averaged day by day (each chosen day against the same
 * weekday in each week) and in total, each rounded on its own: money half up to the cent,
 * counts in tenths beside the whole number. Dated by the nearest week.
 */
function averagedRange(
  nearest: { from: string; to: string },
  weeks: readonly TrendRange[],
): TrendRange {
  const empty: TrendDay = { date: '', orders: 0, netCents: 0 };
  const avgDay = (i: number, pick: (d: TrendDay) => number) =>
    averageHalfUp(weeks.map((w) => pick(w.days[i] ?? empty)));
  const tenthsDay = (i: number, pick: (d: TrendDay) => number) =>
    averageTenths(weeks.map((w) => pick(w.days[i] ?? empty)));
  const days: TrendDay[] = businessDates(nearest.from, nearest.to).map((date, i) => {
    const ordersTenths = tenthsDay(i, (d) => d.orders);
    const refundCountTenths = tenthsDay(i, (d) => d.refundCount ?? 0);
    return {
      date,
      orders: roundHalfUp(ordersTenths, 10),
      netCents: avgDay(i, (d) => d.netCents),
      refundCount: roundHalfUp(refundCountTenths, 10),
      refundCents: avgDay(i, (d) => d.refundCents ?? 0),
      netAfterRefundsCents: avgDay(i, (d) => d.netAfterRefundsCents ?? d.netCents),
      ordersTenths,
      refundCountTenths,
    };
  });
  const avg = (pick: (t: TrendTotals) => number) => averageHalfUp(weeks.map((w) => pick(w.totals)));
  const tenths = (pick: (t: TrendTotals) => number) =>
    averageTenths(weeks.map((w) => pick(w.totals)));
  const ordersTenths = tenths((t) => t.orders);
  const refundCountTenths = tenths((t) => t.refundCount ?? 0);
  return {
    from: nearest.from,
    to: nearest.to,
    totals: {
      orders: roundHalfUp(ordersTenths, 10),
      grossCents: avg((t) => t.grossCents),
      discountCents: avg((t) => t.discountCents),
      netCents: avg((t) => t.netCents),
      refundCount: roundHalfUp(refundCountTenths, 10),
      refundCents: avg((t) => t.refundCents ?? 0),
      netAfterRefundsCents: avg((t) => t.netAfterRefundsCents ?? t.netCents),
      ordersTenths,
      refundCountTenths,
    },
    days,
  };
}

/** Menu versions by id, parsed once per report. */
class MenuCache {
  private readonly seen = new Map<string, { doc: MenuNames; version: number }>();
  constructor(private readonly trx: Trx) {}

  async get(id: string): Promise<{ doc: MenuNames; version: number }> {
    const hit = this.seen.get(id);
    if (hit !== undefined) return hit;
    const row = await this.trx
      .selectFrom('menu_versions')
      .select(['document', 'version'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const doc = MenuDocumentSchema.parse(row.document);
    const menu = {
      doc: {
        items: doc.items,
        modifiers: doc.modifiers,
        modifierGroups: doc.modifierGroups,
        categories: doc.categories,
      },
      version: row.version,
    };
    this.seen.set(id, menu);
    return menu;
  }
}

function n(v: string | number | null | undefined): number {
  return Number(v ?? 0);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** a / b rounded half away from zero, in integers (b > 0), as the sales report rounds. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
