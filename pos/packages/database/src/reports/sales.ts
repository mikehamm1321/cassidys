import { sql } from 'kysely';
import {
  SalesReportSchema,
  type ChannelRow,
  type DiscountRow,
  type HourRow,
  type ProductMixRow,
  type SalesReport,
  type SalesTotals,
} from '@cassidys/contracts';
import type { Db } from '../db';
import {
  countedOrder,
  inReportSnapshot,
  refundsGiven,
  refundTotals,
  reportLocation,
  reportWindow,
} from './counted';

/**
 * M9-T07 sales reports from the hub's relational order view (orders, order_lines,
 * order_adjustments: the current revision of each order). Counted as `reports/counted.ts`
 * defines: orders with a business date in the range (set when sent) that were not
 * cancelled. Gross = line totals before discounts; net = gross − discounts, before tax and
 * fees. Refunds (wave R1, Q-128) are those given on the range's dates, whatever day the order
 * was sold; net after refunds = net − refunds. Hours come from when each order was sent (its
 * OrderSubmitted event), in the shop's time zone. One read-only snapshot (C4).
 */
export class SalesReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<SalesReport> {
    return inReportSnapshot(this.db, (trx) => this.read(trx, locationId, range, generatedAt));
  }

  private async read(
    db: Db,
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<SalesReport> {
    const location = await reportLocation(db, locationId);
    const timeZone = location.timezone;
    // The counted orders, as a reusable SQL fragment.
    const counted = sql`
      SELECT o.id, o.channel, o.fulfillment_type, o.subtotal_cents, o.discount_cents,
             o.tax_cents, o.fee_cents, o.total_cents
      FROM orders o
      WHERE ${countedOrder('o', locationId, range)}`;

    const [totalsRow] = (
      await sql<Record<keyof SalesTotals, string | null>>`
        WITH c AS (${counted})
        SELECT count(*) AS orders,
               sum(subtotal_cents) AS "grossCents",
               sum(discount_cents) AS "discountCents",
               sum(subtotal_cents - discount_cents) AS "netCents",
               sum(tax_cents) AS "taxCents",
               sum(fee_cents) AS "feeCents",
               sum(total_cents) AS "totalCents"
        FROM c`.execute(db)
    ).rows;
    const n = (v: string | number | null | undefined): number => Number(v ?? 0);
    const refunds = refundTotals(
      await refundsGiven(db, locationId, range, reportWindow(location, range, generatedAt)),
    );
    const netCents = n(totalsRow?.netCents);
    const totals: SalesTotals = {
      orders: n(totalsRow?.orders),
      grossCents: n(totalsRow?.grossCents),
      discountCents: n(totalsRow?.discountCents),
      netCents,
      taxCents: n(totalsRow?.taxCents),
      feeCents: n(totalsRow?.feeCents),
      totalCents: n(totalsRow?.totalCents),
      refundCount: refunds.count,
      refundCents: refunds.cents,
      netAfterRefundsCents: netCents - refunds.cents,
    };

    const mix = (
      await sql<{
        itemId: string;
        itemName: string;
        variantId: string;
        variantName: string;
        quantity: string;
        grossCents: string;
        discountCents: string;
      }>`
        WITH c AS (${counted})
        SELECT l.menu_item_id AS "itemId", l.name_snapshot AS "itemName",
               l.variant_id AS "variantId", l.variant_name AS "variantName",
               sum(l.quantity) AS quantity,
               sum(l.extended_cents) AS "grossCents",
               sum(l.discount_cents) AS "discountCents"
        FROM c JOIN order_lines l ON l.order_id = c.id
        GROUP BY l.menu_item_id, l.name_snapshot, l.variant_id, l.variant_name`.execute(db)
    ).rows;
    const productMix: ProductMixRow[] = mix
      .map((r) => {
        const grossCents = n(r.grossCents);
        const discountCents = n(r.discountCents);
        const netCents = grossCents - discountCents;
        return {
          itemId: r.itemId,
          itemName: r.itemName,
          variantId: r.variantId,
          variantName: r.variantName,
          quantity: n(r.quantity),
          grossCents,
          discountCents,
          netCents,
          shareBps: totals.netCents === 0 ? 0 : roundHalfUp(netCents * 10_000, totals.netCents),
        };
      })
      .sort(
        (a, b) =>
          b.netCents - a.netCents ||
          b.quantity - a.quantity ||
          a.itemName.localeCompare(b.itemName) ||
          a.variantName.localeCompare(b.variantName),
      );

    const discounts: DiscountRow[] = (
      await sql<{
        kind: DiscountRow['kind'];
        label: string;
        uses: string;
        orders: string;
        cents: string;
      }>`
        WITH c AS (${counted})
        SELECT a.kind, a.label, count(*) AS uses, count(DISTINCT a.order_id) AS orders,
               -sum(a.cents) AS cents
        FROM c JOIN order_adjustments a ON a.order_id = c.id
        WHERE a.cents < 0
        GROUP BY a.kind, a.label`.execute(db)
    ).rows
      .map((r) => ({
        kind: r.kind,
        label: r.label,
        uses: n(r.uses),
        orders: n(r.orders),
        cents: n(r.cents),
      }))
      .sort((a, b) => b.cents - a.cents || a.label.localeCompare(b.label));

    const byHour = new Map(
      (
        await sql<{ hour: number; orders: string; netCents: string }>`
          WITH c AS (${counted}),
          sent AS (
            SELECT e.order_id, min(e.occurred_at) AS at
            FROM order_events e JOIN c ON c.id = e.order_id
            WHERE e.type = 'OrderSubmitted'
            GROUP BY e.order_id
          )
          SELECT extract(hour FROM sent.at AT TIME ZONE ${timeZone})::int AS hour,
                 count(*) AS orders,
                 sum(c.subtotal_cents - c.discount_cents) AS "netCents"
          FROM c JOIN sent ON sent.order_id = c.id
          GROUP BY 1`.execute(db)
      ).rows.map((r) => [r.hour, r]),
    );
    const hourly: HourRow[] = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      orders: n(byHour.get(hour)?.orders),
      netCents: n(byHour.get(hour)?.netCents),
    }));

    const channels: ChannelRow[] = (
      await sql<{
        channel: ChannelRow['channel'];
        fulfillmentType: ChannelRow['fulfillmentType'];
        orders: string;
        netCents: string;
      }>`
        WITH c AS (${counted})
        SELECT channel, fulfillment_type AS "fulfillmentType", count(*) AS orders,
               sum(subtotal_cents - discount_cents) AS "netCents"
        FROM c GROUP BY channel, fulfillment_type`.execute(db)
    ).rows
      .map((r) => {
        const orders = n(r.orders);
        const netCents = n(r.netCents);
        return {
          channel: r.channel,
          fulfillmentType: r.fulfillmentType,
          orders,
          netCents,
          averageCents: orders === 0 ? 0 : roundHalfUp(netCents, orders),
        };
      })
      .sort((a, b) => b.netCents - a.netCents || a.channel.localeCompare(b.channel));

    return SalesReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: generatedAt.toISOString(),
      totals,
      productMix,
      discounts,
      hourly,
      channels,
    });
  }
}

/**
 * M9-T09: net sales (after discounts, before tax and fees) per business date, counted as in
 * the sales report: sent orders of those dates, not drafts and not cancelled.
 */
export async function netSalesByDay(
  db: Db,
  locationId: string,
  range: { from: string; to: string },
): Promise<Map<string, number>> {
  const rows = (
    await sql<{ date: string; net: string }>`
      SELECT o.business_date AS date, sum(o.subtotal_cents - o.discount_cents) AS net
      FROM orders o
      WHERE ${countedOrder('o', locationId, range)}
      GROUP BY o.business_date`.execute(db)
  ).rows;
  return new Map(rows.map((r) => [r.date, Number(r.net)]));
}

/** a / b rounded half away from zero, in integers (b > 0). */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
