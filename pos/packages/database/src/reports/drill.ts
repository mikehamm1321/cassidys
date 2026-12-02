import { sql, type RawBuilder } from 'kysely';
import {
  CHANNEL_ROW_NAMES,
  DRILL_EMPLOYEE_UNRECORDED,
  DRILL_ZONE_NONE,
  REPORT_DRILL_LIMIT,
  ReportDrillSchema,
  UNRECORDED_ROW_NAME,
  isSelfServiceChannel,
  type ReportDrill,
  type ReportDrillFilters,
  type ReportDrillRow,
} from '@cassidys/contracts';
import type { Db } from '../db';
import {
  countedOrder,
  inReportSnapshot,
  refundsGiven,
  reportLocation,
  reportWindow,
  type ReportRange,
} from './counted';

type Channel = Parameters<typeof isSelfServiceChannel>[0];

/**
 * RPT-R56 (audit G7): the orders behind a report figure. Strictly read only, in one
 * read-only repeatable-read snapshot (`inReportSnapshot`).
 *
 * The orders are the counted ones (`counted.ts`: business date in the range, not a draft, not
 * cancelled), narrowed by the filters, each found exactly as the report it is opened from
 * finds it, so the list's count and net add up to the figure clicked:
 * - who took it: the operations report's rule (the first send's employee, else who started
 *   the order; website, phone assistant and marketplace orders have none);
 * - the hour: the first OrderSubmitted in the shop's time zone (the hourly section); the
 *   kitchen hour: the first OrderFired, with a kitchen time (the first OrderReady at or after
 *   it), as "Kitchen time by hour";
 * - the zone: the hub's delivery evidence on the newest revision (the delivery report);
 * - the driver and door to door: the latest delivered stop and its trip (the delivery report).
 *
 * Refunds are `refundsGiven` (Q-128): those given on these dates, on each listed order. A
 * refund given on these dates on an order of another day is not on any row here, so the
 * refunds column need not add up to the summary's refunds; the counts and net do.
 *
 * Never a customer: no name, phone, address or note leaves this file (none is read).
 */
export class ReportDrillStore {
  constructor(private readonly db: Db) {}

  async orders(
    locationId: string,
    range: ReportRange,
    filters: ReportDrillFilters,
    generatedAt: Date,
  ): Promise<ReportDrill> {
    return inReportSnapshot(this.db, (trx) =>
      this.read(trx, locationId, range, filters, generatedAt),
    );
  }

  private async read(
    trx: Db,
    locationId: string,
    range: ReportRange,
    f: ReportDrillFilters,
    generatedAt: Date,
  ): Promise<ReportDrill> {
    const location = await reportLocation(trx, locationId);
    const tz = location.timezone;
    const delivery = f.zone !== undefined || f.driver !== undefined || f.lateMinutes !== undefined;

    // Conditions on the order itself.
    const onOrder: RawBuilder<unknown>[] = [countedOrder('o', locationId, range)];
    if (f.channel !== undefined) onOrder.push(sql`o.channel = ${f.channel}`);
    if (f.type !== undefined) onOrder.push(sql`o.fulfillment_type = ${f.type}`);
    if (delivery) onOrder.push(sql`o.fulfillment_type = 'DELIVERY'`);
    if (f.date !== undefined) onOrder.push(sql`o.business_date = ${f.date}::date`);
    if (f.order !== undefined) onOrder.push(sql`o.id = ${f.order}`);
    if (f.item !== undefined)
      onOrder.push(
        sql`EXISTS (SELECT 1 FROM order_lines l WHERE l.order_id = o.id AND l.menu_item_id = ${f.item})`,
      );

    // Conditions on what the reports derive from its events, trips and evidence.
    const onFound: RawBuilder<unknown>[] = [];
    if (f.employee === DRILL_EMPLOYEE_UNRECORDED)
      onFound.push(sql`x.taker_id IS NULL AND x.channel NOT IN ('WEB', 'AI_PHONE', 'MARKETPLACE')`);
    else if (f.employee !== undefined) onFound.push(sql`x.taker_id = ${f.employee}`);
    if (f.hour !== undefined)
      onFound.push(sql`extract(hour FROM x.sent AT TIME ZONE ${tz})::int = ${f.hour}`);
    if (f.kitchenHour !== undefined)
      onFound.push(
        sql`x.ready >= x.fired AND extract(hour FROM x.fired AT TIME ZONE ${tz})::int = ${f.kitchenHour}`,
      );
    if (f.driver !== undefined)
      onFound.push(sql`x.delivered_at IS NOT NULL AND x.driver_id::text = ${f.driver}`);
    if (f.lateMinutes !== undefined)
      onFound.push(
        sql`x.delivered_at >= x.fired
          AND extract(epoch FROM x.delivered_at - x.fired) > ${f.lateMinutes * 60}`,
      );
    const matched = sql`(x.delivery->'eligibility'->>'status' = 'MATCH'
      AND x.delivery->'eligibility'->>'zoneId' IS NOT NULL)`;
    if (f.zone === DRILL_ZONE_NONE) onFound.push(sql`NOT coalesce(${matched}, false)`);
    else if (f.zone !== undefined)
      onFound.push(sql`${matched} AND x.delivery->'eligibility'->>'zoneId' = ${f.zone}`);

    const matching = sql`
      WITH c AS (
        SELECT o.id, o.display_number, o.business_date::text AS business_date, o.channel,
               o.fulfillment_type, o.fulfillment_status, o.payment_status,
               o.created_employee_id, o.subtotal_cents - o.discount_cents AS net
        FROM orders o
        WHERE ${sql.join(onOrder, sql` AND `)}
      ), x AS (
        SELECT c.*,
               CASE WHEN c.channel IN ('WEB', 'AI_PHONE', 'MARKETPLACE') THEN NULL
                    ELSE COALESCE(sub.employee_id::text, c.created_employee_id) END AS taker_id,
               ev.sent, ev.fired, ev.ready, d.delivered_at, d.employee_id AS driver_id,
               ${f.zone === undefined ? sql`NULL::jsonb` : sql`rv.snapshot->'delivery'`} AS delivery
        FROM c
        LEFT JOIN LATERAL (
          SELECT e.employee_id FROM order_events e
          WHERE e.order_id = c.id AND e.location_id = ${locationId} AND e.type = 'OrderSubmitted'
          ORDER BY e.seq LIMIT 1) sub ON true
        LEFT JOIN LATERAL (
          SELECT min(e.occurred_at) FILTER (WHERE e.type = 'OrderSubmitted') AS sent,
                 min(e.occurred_at) FILTER (WHERE e.type = 'OrderFired') AS fired,
                 min(e.occurred_at) FILTER (WHERE e.type = 'OrderReady') AS ready
          FROM order_events e
          WHERE e.order_id = c.id
            AND e.type IN ('OrderSubmitted', 'OrderFired', 'OrderReady')) ev ON true
        LEFT JOIN LATERAL (
          SELECT s.delivered_at, r.employee_id
          FROM delivery_run_stops s
          JOIN delivery_runs r ON r.id = s.run_id AND r.location_id = ${locationId}
          WHERE s.order_id = c.id AND s.location_id = ${locationId}
            AND s.delivered_at IS NOT NULL
          ORDER BY s.delivered_at DESC LIMIT 1) d ON true
        ${
          f.zone === undefined
            ? sql``
            : sql`LEFT JOIN LATERAL (
                SELECT snapshot FROM order_revisions
                WHERE order_id = c.id ORDER BY revision DESC LIMIT 1) rv ON true`
        }
      )
      SELECT x.* FROM x
      ${onFound.length === 0 ? sql`` : sql`WHERE ${sql.join(onFound, sql` AND `)}`}`;

    const [sums] = (
      await sql<{ total: number; net: string | null }>`
        WITH m AS (${matching})
        SELECT count(*)::int AS total, sum(m.net) AS net FROM m`.execute(trx)
    ).rows;
    const total = sums?.total ?? 0;
    const netCents = Number(sums?.net ?? 0);

    const found = (
      await sql<{
        id: string;
        display_number: number | null;
        business_date: string;
        channel: Channel;
        fulfillment_type: ReportDrillRow['fulfillmentType'];
        fulfillment_status: string;
        payment_status: string;
        net: string;
        sent: Date | null;
        taker_id: string | null;
        taker_name: string | null;
      }>`
        WITH m AS (${matching})
        SELECT m.id, m.display_number, m.business_date, m.channel, m.fulfillment_type,
               m.fulfillment_status, m.payment_status, m.net, m.sent, m.taker_id,
               emp.display_name AS taker_name
        FROM m
        LEFT JOIN employees emp ON emp.id::text = m.taker_id AND emp.location_id = ${locationId}
        ORDER BY m.sent DESC NULLS LAST, m.business_date DESC,
                 m.display_number DESC NULLS LAST, m.id DESC
        LIMIT ${REPORT_DRILL_LIMIT}`.execute(trx)
    ).rows;

    // Refunds given on these dates, by order; only those on matching orders count here.
    const refunds = await refundsGiven(
      trx,
      locationId,
      range,
      reportWindow(location, range, generatedAt),
    );
    const refundByOrder = new Map<string, number>();
    for (const r of refunds)
      refundByOrder.set(r.orderId, (refundByOrder.get(r.orderId) ?? 0) + r.cents);
    const refunded = [...refundByOrder.keys()];
    const refundedMatching =
      refunded.length === 0
        ? []
        : (
            await sql<{ id: string }>`
              WITH m AS (${matching})
              SELECT m.id FROM m WHERE m.id = ANY(${refunded}::uuid[])`.execute(trx)
          ).rows.map((r) => r.id);
    const refundCents = refundedMatching.reduce((s, id) => s + (refundByOrder.get(id) ?? 0), 0);

    const rows: ReportDrillRow[] = found.map((r) => ({
      orderId: r.id,
      displayNumber: r.display_number,
      businessDate: r.business_date,
      sentAt: r.sent === null ? null : r.sent.toISOString(),
      channel: r.channel,
      fulfillmentType: r.fulfillment_type,
      takenBy: takerOf(r.channel, r.taker_id, r.taker_name),
      netCents: Number(r.net),
      refundCents: refundByOrder.get(r.id) ?? 0,
      status: r.fulfillment_status,
      paymentStatus: r.payment_status,
    }));

    return ReportDrillSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: tz,
      generatedAt: generatedAt.toISOString(),
      filters: f,
      total,
      totals: { netCents, refundCents, netAfterRefundsCents: netCents - refundCents },
      truncated: total > rows.length,
      rows,
    });
  }
}

/** Who took an order, named as the operations report names its rows. */
function takerOf(
  channel: Channel,
  takerId: string | null,
  name: string | null,
): ReportDrillRow['takenBy'] {
  if (isSelfServiceChannel(channel)) return { kind: 'CHANNEL', name: CHANNEL_ROW_NAMES[channel] };
  if (takerId === null) return { kind: 'UNRECORDED', name: UNRECORDED_ROW_NAME };
  return { kind: 'EMPLOYEE', name: name ?? 'Unknown employee' };
}
