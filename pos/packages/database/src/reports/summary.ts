import { sql, type Transaction } from 'kysely';
import {
  DEFAULT_REPORT_DAYPARTS,
  MenuDocumentSchema,
  OrderSnapshotSchema,
  PAN_CRUST_MODIFIER_ID,
  REPORT_DAYPARTS_SETTING,
  ReportDaypartsSettingsSchema,
  SummaryReportSchema,
  type Cart,
  type Daypart,
  type ReportDaypartsSettings,
  type SummaryCouponRow,
  type SummaryDaypartRow,
  type SummaryReportSection,
  type Channel,
  type FulfillmentType,
  type MenuDocument,
  type PricedLine,
  type ReportCompare,
  type ReportCompareMode,
  type SalesTotals,
  type SummaryChange,
  type SummaryChannelRow,
  type SummaryFigures,
  type SummaryGroupRow,
  type SummaryItemRow,
  type SummaryOrderTypeRow,
  type SummaryReport,
  type SummarySpecialtyRow,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { businessDates } from './dates';
import { countedOrder } from './counted';
import { averageHalfUp, averageTenths, compareCountTenths, compareRangesOf } from './compare';
import { SalesReportStore } from './sales';
import { ChoiceTally, ToppingTally, TWELFTHS } from './toppings';
import { groupOf, groupSizeOf } from './group-sizes';

type Trx = Transaction<Database>;
type MenuParts = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups' | 'categories'>;
interface Range {
  from: string;
  to: string;
}

/** Always listed, in this order when their sales are equal (the owner's four channels). */
const CHANNELS: readonly Channel[] = ['COUNTER', 'PHONE', 'AI_PHONE', 'WEB'];
/** Always listed (the shop's three order types). */
const ORDER_TYPES: readonly FulfillmentType[] = ['PICKUP', 'DELIVERY', 'DINE_IN'];

/**
 * Wave 16 business summary: the day's sales against the same number of days before, by
 * channel and order type, by menu group, by pizza, by topping and by item. Strictly read
 * only, in one repeatable-read snapshot so its parts agree.
 *
 * It does not count anything a second way: the totals, the product mix and the channel
 * rows are the sales report's own (`SalesReportStore`, run inside the same snapshot), and
 * the menu groups and toppings follow the trend report (the menu version each order was
 * priced on, a specialty's recipe expanded and weighted in twelfths). Only the pizza and
 * topping detail reads each order's newest snapshot, one business day at a time.
 */
/**
 * The parts of the summary, so a CSV download builds only the one it needs (wave 16, w53: a
 * download used to rebuild the whole report, the period before and every order's cart).
 */
export type SummaryPart =
  | 'figures'
  | 'channels'
  | 'groups'
  | 'specialties'
  | 'ingredients'
  | 'items'
  | 'dayparts'
  | 'coupons'
  | 'choices';
const ALL_PARTS: readonly SummaryPart[] = [
  'figures',
  'channels',
  'groups',
  'specialties',
  'ingredients',
  'items',
  'dayparts',
  'coupons',
  'choices',
];
/** The part each CSV file is made from. */
export const SUMMARY_SECTION_PART: Record<SummaryReportSection, SummaryPart> = {
  channels: 'channels',
  'order-types': 'channels',
  'menu-groups': 'groups',
  specialties: 'specialties',
  ingredients: 'ingredients',
  items: 'items',
  dayparts: 'dayparts',
  coupons: 'coupons',
  'menu-group-types': 'groups',
  'menu-group-sizes': 'groups',
  'ingredient-sizes': 'ingredients',
  choices: 'choices',
};

const NO_TOTALS: SalesTotals = {
  orders: 0,
  grossCents: 0,
  discountCents: 0,
  netCents: 0,
  taxCents: 0,
  feeCents: 0,
  totalCents: 0,
  refundCount: 0,
  refundCents: 0,
  netAfterRefundsCents: 0,
};

export class SummaryReportStore {
  constructor(private readonly db: Db) {}

  /**
   * The summary for these dates. `parts` limits what is built (for a CSV); a part left out
   * comes back empty (zero figures, no rows), so the shape is always the same. `compare`
   * (RPT-R56) is what the figures are compared with: the days just before by default.
   */
  async report(
    locationId: string,
    range: Range,
    generatedAt: Date,
    parts: readonly SummaryPart[] = ALL_PARTS,
    compare: ReportCompareMode = 'previous',
  ): Promise<SummaryReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt, new Set(parts), compare));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: Range,
    generatedAt: Date,
    want: ReadonlySet<SummaryPart>,
    mode: ReportCompareMode,
  ): Promise<SummaryReport> {
    // RPT-R56: the dates compared with, nearest first (one range unless weekday4).
    const ranges = compareRangesOf(range, mode);
    const previousRange = ranges[0] ?? range;
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff', 'settings'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const salesStore = new SalesReportStore(trx);
    // The sales report is needed for every part but the pizza and topping detail.
    const needSales = ['figures', 'channels', 'groups', 'items', 'dayparts', 'coupons'].some((p) =>
      want.has(p as SummaryPart),
    );
    const sales = needSales ? await salesStore.report(locationId, range, generatedAt) : undefined;
    const totals = sales?.totals ?? NO_TOTALS;

    let figures = summaryFigures(NO_TOTALS, NO_EXTRAS, NO_TOTALS, NO_EXTRAS);
    let hadPreviousSales = false;
    const hadSales = ranges.map(() => false);
    let used = 0;
    if (want.has('figures')) {
      const befores: Earlier[] = [];
      for (const r of ranges)
        befores.push({
          totals: (await salesStore.report(locationId, r, generatedAt)).totals,
          extras: await this.extras(trx, locationId, r),
        });
      befores.forEach((b, i) => (hadSales[i] = b.totals.orders > 0));
      const extras = await this.extras(trx, locationId, range);
      if (mode === 'weekday4') {
        // A week with no counted orders is left out of the average (the shop was shut).
        const weeks = befores.filter((b) => b.totals.orders > 0);
        figures = averagedFigures(totals, extras, weeks);
        used = weeks.length;
      } else {
        const before = befores[0] ?? { totals: NO_TOTALS, extras: NO_EXTRAS };
        figures = summaryFigures(totals, extras, before.totals, before.extras);
        used = 1;
      }
      hadPreviousSales = hadSales.some(Boolean);
    }
    const compare: ReportCompare = {
      mode,
      ranges: ranges.map((r, i) => ({ from: r.from, to: r.to, hadSales: hadSales[i] ?? false })),
      used,
    };

    // Channels and order types from the sales report's channel × order type rows.
    const channelAcc = new Map<string, { orders: number; net: number }>(
      CHANNELS.map((c) => [c, { orders: 0, net: 0 }]),
    );
    const typeAcc = new Map<string, { orders: number; net: number }>(
      ORDER_TYPES.map((t) => [t, { orders: 0, net: 0 }]),
    );
    for (const row of want.has('channels') ? (sales?.channels ?? []) : []) {
      for (const [acc, key] of [
        [channelAcc, row.channel],
        [typeAcc, row.fulfillmentType],
      ] as const) {
        const seen = acc.get(key) ?? { orders: 0, net: 0 };
        seen.orders += row.orders;
        seen.net += row.netCents;
        acc.set(key, seen);
      }
    }
    const rank = (order: readonly string[]) => (a: [string, unknown], b: [string, unknown]) => {
      const ia = order.indexOf(a[0]);
      const ib = order.indexOf(b[0]);
      return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
    };
    const ordersRow = (v: { orders: number; net: number }) => ({
      orders: v.orders,
      netCents: v.net,
      shareBps: share(v.net, totals.netCents),
      averageCents: v.orders === 0 ? 0 : roundHalfUp(v.net, v.orders),
    });
    const channels: SummaryChannelRow[] = [...channelAcc.entries()]
      .sort(rank(CHANNELS))
      .map(([channel, v]) => ({ channel: channel as Channel, ...ordersRow(v) }))
      .sort((a, b) => b.netCents - a.netCents);
    const orderTypes: SummaryOrderTypeRow[] = [...typeAcc.entries()]
      .sort(rank(ORDER_TYPES))
      .map(([type, v]) => ({ fulfillmentType: type as FulfillmentType, ...ordersRow(v) }))
      .sort((a, b) => b.netCents - a.netCents);

    // Items: the product mix with the share of units it lacks.
    const mix = sales?.productMix ?? [];
    const allUnits = mix.reduce((s, p) => s + p.quantity, 0);
    const items: SummaryItemRow[] = want.has('items')
      ? mix.map((p) => ({ ...p, unitShareBps: share(p.quantity, allUnits) }))
      : [];

    const menus = new MenuCache(trx);
    const groups = want.has('groups')
      ? await this.groups(trx, menus, locationId, range, totals.netCents, allUnits)
      : [];

    // Pizzas and toppings need each order's cart (a split pizza's sections, what was taken
    // off): the newest revision's snapshot, as the trend report reads it.
    const pizzas = want.has('specialties') ? new PizzaTally() : undefined;
    const toppings = want.has('ingredients') ? new ToppingTally() : undefined;
    const choices = want.has('choices') ? new ChoiceTally() : undefined;
    if (pizzas !== undefined || toppings !== undefined || choices !== undefined) {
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
          pizzas?.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
          toppings?.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
          choices?.addOrder(snapshot.quote.lines, menu.doc, menu.version);
        }
      }
    }

    const dayparts = want.has('dayparts')
      ? await this.dayparts(trx, locationId, range, location, totals.netCents)
      : [];
    const coupons = want.has('coupons') ? await this.coupons(trx, locationId, range, totals) : [];

    return SummaryReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: location.timezone,
      generatedAt: generatedAt.toISOString(),
      previous: previousRange,
      hadPreviousSales,
      compare,
      totals,
      figures,
      channels,
      orderTypes,
      groups,
      specialties: pizzas?.rows() ?? [],
      ingredients: toppings?.rows() ?? [],
      choices: choices?.rows() ?? [],
      items,
      dayparts,
      coupons,
    });
  }

  /**
   * Orders and net by part of the day, from the minute each order was sent (its first
   * OrderSubmitted, in the shop's time zone), exactly as the sales report's hourly section
   * finds the hour, so the parts add up to the hours.
   */
  private async dayparts(
    trx: Trx,
    locationId: string,
    range: Range,
    location: { timezone: string; business_day_cutoff: string; settings: Record<string, unknown> },
    netCents: number,
  ): Promise<SummaryDaypartRow[]> {
    const cutoff = clockMinutes(location.business_day_cutoff.slice(0, 5));
    const parts = daypartStarts(location.settings[REPORT_DAYPARTS_SETTING], cutoff);
    const acc = parts.map(() => ({ orders: 0, net: 0 }));
    const rows = (
      await sql<{ minute: number; orders: string; net: string }>`
        WITH c AS (
          SELECT o.id, o.subtotal_cents, o.discount_cents
          FROM orders o
          WHERE ${countedOrder('o', locationId, range)}
        ),
        sent AS (
          SELECT e.order_id, min(e.occurred_at) AS at
          FROM order_events e JOIN c ON c.id = e.order_id
          WHERE e.type = 'OrderSubmitted'
          GROUP BY e.order_id
        )
        SELECT (extract(hour FROM sent.at AT TIME ZONE ${location.timezone}) * 60
                + extract(minute FROM sent.at AT TIME ZONE ${location.timezone}))::int AS minute,
               count(*) AS orders,
               sum(c.subtotal_cents - c.discount_cents) AS net
        FROM c JOIN sent ON sent.order_id = c.id
        GROUP BY 1`.execute(trx)
    ).rows;
    for (const row of rows) {
      const index = daypartIndex(row.minute, parts, cutoff);
      const seen = acc[index];
      if (seen === undefined) continue;
      seen.orders += n(row.orders);
      seen.net += n(row.net);
    }
    return parts.map((p, i) => {
      const v = acc[i] ?? { orders: 0, net: 0 };
      return {
        daypart: p.daypart,
        startsAt: clockText(p.start),
        endsAt: clockText(parts[i + 1]?.start ?? cutoff),
        orders: v.orders,
        netCents: v.net,
        shareBps: share(v.net, netCents),
        averageCents: v.orders === 0 ? 0 : roundHalfUp(v.net, v.orders),
      };
    });
  }

  /**
   * Each coupon or discount (kind and label, the discounts the sales report lists: an
   * adjustment that takes money off), with the net sales and average ticket of the orders it
   * was on, against the average of the other counted orders.
   */
  private async coupons(
    trx: Trx,
    locationId: string,
    range: Range,
    totals: SalesTotals,
  ): Promise<SummaryCouponRow[]> {
    const rows = (
      await sql<{
        kind: SummaryCouponRow['kind'];
        label: string;
        uses: string;
        orders: string;
        cents: string;
        net: string;
      }>`
        WITH c AS (
          SELECT o.id, o.subtotal_cents, o.discount_cents
          FROM orders o
          WHERE ${countedOrder('o', locationId, range)}
        ),
        used AS (
          SELECT a.kind, a.label, a.order_id, count(*) AS uses, -sum(a.cents) AS cents
          FROM c JOIN order_adjustments a ON a.order_id = c.id
          WHERE a.cents < 0
          GROUP BY a.kind, a.label, a.order_id
        )
        SELECT u.kind, u.label, sum(u.uses) AS uses, count(*) AS orders, sum(u.cents) AS cents,
               sum(c.subtotal_cents - c.discount_cents) AS net
        FROM used u JOIN c ON c.id = u.order_id
        GROUP BY u.kind, u.label`.execute(trx)
    ).rows;
    return rows
      .map((r) => {
        const orders = n(r.orders);
        const net = n(r.net);
        const otherOrders = totals.orders - orders;
        return {
          kind: r.kind,
          label: r.label,
          uses: n(r.uses),
          orders,
          discountCents: n(r.cents),
          netCents: net,
          averageCents: orders === 0 ? 0 : roundHalfUp(net, orders),
          averageWithoutCents:
            otherOrders <= 0 ? null : roundHalfUp(totals.netCents - net, otherOrders),
        };
      })
      .sort(
        (a, b) =>
          b.discountCents - a.discountCents ||
          a.label.localeCompare(b.label) ||
          a.kind.localeCompare(b.kind),
      );
  }

  /** Items sold (line quantities) and delivery fees charged, over the counted orders. */
  private async extras(
    trx: Trx,
    locationId: string,
    range: Range,
  ): Promise<{ items: number; deliveryFeeCents: number }> {
    const counted = sql`
      SELECT o.id FROM orders o
      WHERE ${countedOrder('o', locationId, range)}`;
    const [row] = (
      await sql<{ items: string | null; fees: string | null }>`
        WITH c AS (${counted})
        SELECT
          (SELECT sum(l.quantity) FROM c JOIN order_lines l ON l.order_id = c.id) AS items,
          (SELECT sum((f->>'cents')::bigint)
             FROM c
             CROSS JOIN LATERAL (
               SELECT snapshot FROM order_revisions
               WHERE order_id = c.id ORDER BY revision DESC LIMIT 1
             ) r
             CROSS JOIN LATERAL jsonb_array_elements(r.snapshot->'quote'->'fees') f
             WHERE f->>'kind' = 'DELIVERY') AS fees`.execute(trx)
    ).rows;
    return { items: n(row?.items), deliveryFeeCents: n(row?.fees) };
  }

  /**
   * Units and net by menu category, found as the trend report finds them; RPT-S1: each split
   * by order type and by size (`group-sizes.ts`), from the same lines, so both add up to it.
   */
  private async groups(
    trx: Trx,
    menus: MenuCache,
    locationId: string,
    range: Range,
    netCents: number,
    units: number,
  ): Promise<SummaryGroupRow[]> {
    const lineGroups = (
      await sql<{
        menuVersionId: string;
        itemId: string;
        itemName: string;
        variantId: string;
        variantName: string;
        type: FulfillmentType;
        pan: boolean;
        quantity: string;
        net: string;
      }>`
        WITH lines AS (
          SELECT o.menu_version_id, o.fulfillment_type, l.menu_item_id, l.name_snapshot,
                 l.variant_id, l.variant_name, l.quantity,
                 l.extended_cents - l.discount_cents AS net,
                 EXISTS (
                   SELECT 1 FROM jsonb_array_elements(l.components) c
                   WHERE c->>'modifierId' = ${PAN_CRUST_MODIFIER_ID}
                     AND (c->>'action') IS DISTINCT FROM 'REMOVE'
                 ) AS pan
          FROM orders o JOIN order_lines l ON l.order_id = o.id
          WHERE ${countedOrder('o', locationId, range)}
        )
        SELECT menu_version_id AS "menuVersionId", menu_item_id AS "itemId",
               max(name_snapshot) AS "itemName", variant_id AS "variantId",
               variant_name AS "variantName", fulfillment_type AS type, pan,
               sum(quantity) AS quantity, sum(net) AS net
        FROM lines
        GROUP BY 1, 2, 4, 5, 6, 7`.execute(trx)
    ).rows;
    interface Acc {
      categoryId: string | null;
      name: string;
      version: number;
      units: number;
      net: number;
      types: Map<string, { units: number; net: number }>;
      sizes: Map<string, { name: string; version: number; units: number; net: number }>;
    }
    const acc = new Map<string, Acc>();
    for (const g of lineGroups) {
      const menu = await menus.get(g.menuVersionId);
      const group = groupOf(menu.doc, g.itemId);
      const quantity = n(g.quantity);
      const net = n(g.net);
      const key = group.categoryId ?? '';
      let seen = acc.get(key);
      if (seen === undefined) {
        seen = {
          ...group,
          version: menu.version,
          units: 0,
          net: 0,
          types: new Map(),
          sizes: new Map(),
        };
        acc.set(key, seen);
      } else if (group.categoryId !== null && menu.version > seen.version) {
        // The name from the newest menu, so a renamed group shows its current name.
        seen.name = group.name;
        seen.version = menu.version;
      }
      seen.units += quantity;
      seen.net += net;
      const type = seen.types.get(g.type) ?? { units: 0, net: 0 };
      type.units += quantity;
      type.net += net;
      seen.types.set(g.type, type);
      const size = groupSizeOf(menu.doc.items, g, g.pan);
      let s = seen.sizes.get(size.key);
      if (s === undefined) {
        s = { name: size.name, version: menu.version, units: 0, net: 0 };
        seen.sizes.set(size.key, s);
      } else if (menu.version > s.version) {
        s.name = size.name;
        s.version = menu.version;
      }
      s.units += quantity;
      s.net += net;
    }
    const part = (v: { units: number; net: number }, g: Acc) => ({
      units: v.units,
      unitShareBps: share(v.units, g.units),
      netCents: v.net,
      shareBps: share(v.net, g.net),
      averagePriceCents: v.units === 0 ? 0 : roundHalfUp(v.net, v.units),
    });
    return [...acc.values()]
      .map((g) => ({
        categoryId: g.categoryId,
        name: g.name,
        units: g.units,
        unitShareBps: share(g.units, units),
        netCents: g.net,
        shareBps: share(g.net, netCents),
        averagePriceCents: g.units === 0 ? 0 : roundHalfUp(g.net, g.units),
        // The shop's three order types always; catering only when there was some.
        byType: [...ORDER_TYPES, 'CATERING' as const]
          .filter((t) => ORDER_TYPES.includes(t) || g.types.has(t))
          .map((t) => ({ fulfillmentType: t, ...part(g.types.get(t) ?? { units: 0, net: 0 }, g) })),
        sizes: [...g.sizes.entries()]
          .map(([key, s]) => ({ key, name: s.name, ...part(s, g) }))
          .sort(
            (a, b) => b.netCents - a.netCents || b.units - a.units || a.name.localeCompare(b.name),
          ),
      }))
      .sort((a, b) => b.netCents - a.netCents || b.units - a.units || a.name.localeCompare(b.name));
  }
}

const NO_EXTRAS = { items: 0, deliveryFeeCents: 0 };

/** One range compared with: the sales report's totals and the summary's extras. */
interface Earlier {
  totals: SalesTotals;
  extras: { items: number; deliveryFeeCents: number };
}
const DAY_MINUTES = 1440;

/** "11:30" → 690. */
function clockMinutes(time: string): number {
  const [h, m] = time.split(':');
  return Number(h ?? 0) * 60 + Number(m ?? 0);
}

/** 690 → "11:30". */
function clockText(minutes: number): string {
  const m = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * The five parts of the business day and the minute each starts, from the shop's setting
 * (`reportDayparts`), else the defaults: before lunch from the cutoff, then lunch,
 * afternoon, dinner and late. A setting whose starts do not come one after another from the
 * cutoff (or is not four times) is not used.
 */
export function daypartStarts(
  setting: unknown,
  cutoff: number,
): { daypart: Daypart; start: number }[] {
  const build = (s: ReportDaypartsSettings) => [
    { daypart: 'EARLY' as const, start: cutoff },
    { daypart: 'LUNCH' as const, start: clockMinutes(s.lunch) },
    { daypart: 'AFTERNOON' as const, start: clockMinutes(s.afternoon) },
    { daypart: 'DINNER' as const, start: clockMinutes(s.dinner) },
    { daypart: 'LATE' as const, start: clockMinutes(s.late) },
  ];
  const parsed = ReportDaypartsSettingsSchema.safeParse(setting);
  if (parsed.success) {
    const parts = build(parsed.data);
    const shifted = parts.map((p) => fromCutoff(p.start, cutoff));
    if (shifted.every((m, i) => i < 2 || m > (shifted[i - 1] ?? 0))) return parts;
  }
  return build(DEFAULT_REPORT_DAYPARTS);
}

/** Minutes since the business day began (the cutoff), 0 to 1439. */
function fromCutoff(minute: number, cutoff: number): number {
  return (((minute - cutoff) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
}

/** Which part a local minute of the day falls in: the last one started by then. */
export function daypartIndex(
  minute: number,
  parts: readonly { start: number }[],
  cutoff: number,
): number {
  const at = fromCutoff(minute, cutoff);
  let index = 0;
  parts.forEach((p, i) => {
    if (i > 0 && fromCutoff(p.start, cutoff) <= at) index = i;
  });
  return index;
}

/** The day's figures against the dates before. */
function summaryFigures(
  now: SalesTotals,
  nowExtras: { items: number; deliveryFeeCents: number },
  before: SalesTotals,
  beforeExtras: { items: number; deliveryFeeCents: number },
): SummaryFigures {
  const average = (t: SalesTotals) => (t.orders === 0 ? 0 : roundHalfUp(t.netCents, t.orders));
  const perOrder = (items: number, t: SalesTotals) =>
    t.orders === 0 ? 0 : roundHalfUp(items * 100, t.orders);
  return {
    netCents: compareFigure(now.netCents, before.netCents),
    grossCents: compareFigure(now.grossCents, before.grossCents),
    discountCents: compareFigure(now.discountCents, before.discountCents),
    taxCents: compareFigure(now.taxCents, before.taxCents),
    deliveryFeeCents: compareFigure(nowExtras.deliveryFeeCents, beforeExtras.deliveryFeeCents),
    orders: compareFigure(now.orders, before.orders),
    averageTicketCents: compareFigure(average(now), average(before)),
    itemsPerOrderHundredths: compareFigure(
      perOrder(nowExtras.items, now),
      perOrder(beforeExtras.items, before),
    ),
    // Wave R1 (Q-128): the sales report's refunds and net after refunds, as given each day.
    refundCents: compareFigure(now.refundCents ?? 0, before.refundCents ?? 0),
    refundCount: compareFigure(now.refundCount ?? 0, before.refundCount ?? 0),
    netAfterRefundsCents: compareFigure(
      now.netAfterRefundsCents ?? now.netCents,
      before.netAfterRefundsCents ?? before.netCents,
    ),
  };
}

/**
 * RPT-R56 (weekday4): the figures against the average of the weeks used. Money is the
 * average of each week's figure, rounded half up to the cent; orders and refunds counted as
 * tenths; the average ticket and items per order are those weeks' net (items) over their
 * orders, so a quiet week weighs what it sold. With no weeks every figure has nothing before.
 */
function averagedFigures(
  now: SalesTotals,
  nowExtras: { items: number; deliveryFeeCents: number },
  weeks: readonly Earlier[],
): SummaryFigures {
  const avg = (pick: (e: Earlier) => number) => averageHalfUp(weeks.map(pick));
  const tenths = (pick: (e: Earlier) => number) => averageTenths(weeks.map(pick));
  const sum = (pick: (e: Earlier) => number) => weeks.reduce((s, e) => s + pick(e), 0);
  const orders = sum((e) => e.totals.orders);
  const ratio = (top: number, scale: number) =>
    orders === 0 ? 0 : roundHalfUp(top * scale, orders);
  const average = now.orders === 0 ? 0 : roundHalfUp(now.netCents, now.orders);
  const perOrder = now.orders === 0 ? 0 : roundHalfUp(nowExtras.items * 100, now.orders);
  return {
    netCents: compareFigure(
      now.netCents,
      avg((e) => e.totals.netCents),
    ),
    grossCents: compareFigure(
      now.grossCents,
      avg((e) => e.totals.grossCents),
    ),
    discountCents: compareFigure(
      now.discountCents,
      avg((e) => e.totals.discountCents),
    ),
    taxCents: compareFigure(
      now.taxCents,
      avg((e) => e.totals.taxCents),
    ),
    deliveryFeeCents: compareFigure(
      nowExtras.deliveryFeeCents,
      avg((e) => e.extras.deliveryFeeCents),
    ),
    orders: compareCountTenths(
      now.orders,
      tenths((e) => e.totals.orders),
    ),
    averageTicketCents: compareFigure(
      average,
      ratio(
        sum((e) => e.totals.netCents),
        1,
      ),
    ),
    itemsPerOrderHundredths: compareFigure(
      perOrder,
      ratio(
        sum((e) => e.extras.items),
        100,
      ),
    ),
    refundCents: compareFigure(
      now.refundCents ?? 0,
      avg((e) => e.totals.refundCents ?? 0),
    ),
    refundCount: compareCountTenths(
      now.refundCount ?? 0,
      tenths((e) => e.totals.refundCount ?? 0),
    ),
    netAfterRefundsCents: compareFigure(
      now.netAfterRefundsCents ?? now.netCents,
      avg((e) => e.totals.netAfterRefundsCents ?? e.totals.netCents),
    ),
  };
}

/**
 * A figure against the one before: the change, and the change as a share of the figure
 * before in basis points (rounded half away from zero), or null when there was nothing
 * before to compare with. The one comparison every report section uses.
 */
export function compareFigure(now: number, before: number): SummaryChange {
  return {
    now,
    before,
    change: now - before,
    changeBps: before === 0 ? null : roundHalfUp((now - before) * 10_000, Math.abs(before)),
  };
}

/**
 * Shares `amount` (integer cents) out by `weights`, to the cent: each part's exact share
 * rounded down, then the leftover cents one each to the parts with the largest remainder
 * (the first of equal ones). A negative amount is shared as its size, then negated.
 */
export function splitByWeights(amount: number, weights: readonly number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) return weights.map(() => 0);
  const size = Math.abs(amount);
  const parts = weights.map((w, index) => {
    const exact = size * w;
    return { index, floor: Math.floor(exact / total), remainder: exact % total };
  });
  let left = size - parts.reduce((s, p) => s + p.floor, 0);
  for (const p of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (left === 0) break;
    p.floor += 1;
    left -= 1;
  }
  return parts.map((p) => (amount < 0 ? -p.floor : p.floor));
}

/**
 * Pizzas by the pizza each section is (a specialty or build your own): a whole pizza is 12
 * twelfths of its own item; a split pizza gives each section its portion of the line's
 * quantity and the same share of its net. Pizza lines are the menu's PIZZA items.
 */
class PizzaTally {
  private readonly acc = new Map<
    string,
    {
      name: string;
      version: number;
      specialty: boolean;
      twelfths: number;
      net: number;
      sizes: Map<string, { name: string; version: number; twelfths: number; net: number }>;
    }
  >();

  addOrder(
    cart: Cart,
    lines: readonly PricedLine[],
    menu: Pick<MenuDocument, 'items'>,
    version: number,
  ): void {
    const items = new Map(menu.items.map((i) => [i.id, i]));
    const cartLines = new Map(cart.lines.map((l, i) => [l.lineId ?? `#${String(i)}`, l]));
    lines.forEach((line, index) => {
      if (items.get(line.itemId)?.kind !== 'PIZZA') return;
      const cartLine = cartLines.get(line.lineId) ?? cart.lines[index];
      const scopes =
        cartLine?.sections === undefined
          ? [{ itemId: line.itemId, twelfths: TWELFTHS.WHOLE }]
          : cartLine.sections.parts.map((p) => ({
              itemId: p.itemId,
              twelfths: TWELFTHS[p.portion],
            }));
      const nets = splitByWeights(
        line.extendedCents - line.discountCents,
        scopes.map((s) => s.twelfths),
      );
      scopes.forEach((scope, i) => {
        const item = items.get(scope.itemId);
        const twelfths = scope.twelfths * line.quantity;
        const net = nets[i] ?? 0;
        let seen = this.acc.get(scope.itemId);
        if (seen === undefined) {
          seen = {
            name: item?.name ?? (scopes.length === 1 ? line.itemName : scope.itemId),
            version,
            specialty: (item?.recipe?.includedModifierIds.length ?? 0) > 0,
            twelfths: 0,
            net: 0,
            sizes: new Map(),
          };
          this.acc.set(scope.itemId, seen);
        } else if (item !== undefined && version > seen.version) {
          seen.name = item.name;
          seen.specialty = (item.recipe?.includedModifierIds.length ?? 0) > 0;
          seen.version = version;
        }
        seen.twelfths += twelfths;
        seen.net += net;
        // Kept apart by the size's id, so a renamed size stays one row under its newest name.
        let size = seen.sizes.get(line.variantId);
        if (size === undefined) {
          size = { name: line.variantName, version, twelfths: 0, net: 0 };
          seen.sizes.set(line.variantId, size);
        } else if (version >= size.version) {
          size.name = line.variantName;
          size.version = version;
        }
        size.twelfths += twelfths;
        size.net += net;
      });
    });
  }

  rows(): SummarySpecialtyRow[] {
    const all = [...this.acc.values()];
    const twelfths = all.reduce((s, p) => s + p.twelfths, 0);
    const net = all.reduce((s, p) => s + p.net, 0);
    return [...this.acc.entries()]
      .map(([itemId, p]) => ({
        itemId,
        name: p.name,
        specialty: p.specialty,
        unitsTwelfths: p.twelfths,
        unitShareBps: share(p.twelfths, twelfths),
        netCents: p.net,
        shareBps: share(p.net, net),
        sizes: [...p.sizes.entries()]
          .map(([variantId, s]) => ({
            variantId,
            name: s.name,
            unitsTwelfths: s.twelfths,
            netCents: s.net,
          }))
          .sort(
            (a, b) =>
              b.unitsTwelfths - a.unitsTwelfths ||
              b.netCents - a.netCents ||
              a.name.localeCompare(b.name),
          ),
      }))
      .sort(
        (a, b) =>
          b.netCents - a.netCents ||
          b.unitsTwelfths - a.unitsTwelfths ||
          a.name.localeCompare(b.name),
      );
  }
}

/** Menu versions by id, parsed once per report. */
class MenuCache {
  private readonly seen = new Map<string, { doc: MenuParts; version: number }>();
  constructor(private readonly trx: Trx) {}

  async get(id: string): Promise<{ doc: MenuParts; version: number }> {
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

function share(part: number, whole: number): number {
  return whole === 0 ? 0 : roundHalfUp(part * 10_000, whole);
}

function n(v: string | number | null | undefined): number {
  return Number(v ?? 0);
}

/** a / b rounded half away from zero, in integers (b > 0), as the sales report rounds. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
