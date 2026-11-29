import { sql, type Transaction } from 'kysely';
import {
  ServiceReportSchema,
  type ServiceDelivery,
  type ServiceDriverRow,
  type ServiceKitchen,
  type ServicePickup,
  type ServiceReport,
} from '@cassidys/contracts';
import type { Db } from '../db';
import { countedOrder } from './counted';
import { lateDeliveryMinutes } from '../store-settings';
import type { Database } from '../schema';
import { compareService, previousRangeOf } from './compare';

type Trx = Transaction<Database>;
interface Timing {
  orders: number;
  median: number | null;
  p90: number | null;
}
/** One aggregate row: measured and not-measured counts, median and 90th percentile. */
interface StatRow {
  measured: number;
  missing: number;
  median: number | null;
  p90: number | null;
}

/**
 * Wave 10: the service report (how fast the kitchen and the drivers are). Read-only: one
 * repeatable-read, read-only snapshot so its parts agree, SELECTs only.
 *
 * Counted as the sales report counts (orders with a business date in the range, not DRAFT or
 * CANCELLED). The timestamps are the ones the hub keeps (see the contract):
 * - sent = the first OrderFired event. An order taken for later fires at its time, so it is
 *   timed from then, never from when it was taken. An order never fired is not measured.
 * - ready = the first OrderReady event. The kitchen screen's bump is per station and a
 *   printer-only station has none, so the order's own Ready step is the one every order has.
 *   (Q-91: the bump that finishes the last station writes that same event; an order recalled
 *   and bumped again is still timed to its first Ready.)
 * - out / delivered = the delivery run and stop that delivered it (dispatch store).
 * - picked up = the first OrderPickedUp event (pressed when the customer takes it).
 * A step out of order (a device clock behind) is not measured rather than counted negative.
 */
export class ServiceReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<ServiceReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const report = await this.read(trx, locationId, range, generatedAt);
        // Wave 16 (w53): the headline times against the days before, in the same snapshot.
        const previous = previousRangeOf(range);
        const before = await this.read(trx, locationId, previous, generatedAt);
        const counted = before.kitchen.orders + before.kitchen.notMeasured;
        return { ...report, comparison: compareService(report, before, previous, counted > 0) };
      });
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<ServiceReport> {
    const { timezone: timeZone, settings } = await trx
      .selectFrom('locations')
      .select(['timezone', 'settings'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    // Q-130: a delivery is late over the shop's setting (45 minutes unless changed), sent to
    // delivered; the Overview's late tile reads the same setting.
    const lateSeconds = lateDeliveryMinutes(settings) * 60;

    // Each counted order with its life's timestamps (the sales report's counting).
    const timed = sql`
      WITH c AS (
        SELECT o.id, o.fulfillment_type
        FROM orders o
        WHERE ${countedOrder('o', locationId, range)}
      ), ev AS (
        SELECT e.order_id,
               min(e.occurred_at) FILTER (WHERE e.type = 'OrderFired') AS fired,
               min(e.occurred_at) FILTER (WHERE e.type = 'OrderReady') AS ready,
               min(e.occurred_at) FILTER (WHERE e.type = 'OrderPickedUp') AS picked
        FROM order_events e JOIN c ON c.id = e.order_id
        WHERE e.location_id = ${locationId}
          AND e.type IN ('OrderFired', 'OrderReady', 'OrderPickedUp')
        GROUP BY e.order_id
      )
      SELECT c.id, c.fulfillment_type AS type, ev.fired,
             CASE WHEN ev.ready >= ev.fired
               THEN extract(epoch FROM ev.ready - ev.fired)::float8 END AS kitchen,
             CASE WHEN ev.picked >= ev.fired
               THEN extract(epoch FROM ev.picked - ev.fired)::float8 END AS handover
      FROM c LEFT JOIN ev ON ev.order_id = c.id`;
    // count, median and 90th percentile of one column of seconds, rounded in SQL.
    const stats = (column: string) => {
      const col = sql.ref(column);
      return sql`count(${col})::int AS measured, (count(*) - count(${col}))::int AS missing,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${col}))::int AS median,
        round(percentile_cont(0.9) WITHIN GROUP (ORDER BY ${col}))::int AS p90`;
    };
    const timing = (r: StatRow | undefined): Timing => ({
      orders: r?.measured ?? 0,
      median: r?.median ?? null,
      p90: r?.p90 ?? null,
    });

    const [all] = (
      await sql<StatRow>`WITH t AS (${timed}) SELECT ${stats('kitchen')} FROM t`.execute(trx)
    ).rows;
    const byType = (
      await sql<StatRow & { type: ServiceKitchen['byType'][number]['type'] }>`
        WITH t AS (${timed}) SELECT type, ${stats('kitchen')} FROM t GROUP BY type ORDER BY type`.execute(
        trx,
      )
    ).rows;
    const byHour = (
      await sql<StatRow & { hour: number }>`
        WITH t AS (${timed})
        SELECT extract(hour FROM fired AT TIME ZONE ${timeZone})::int AS hour, ${stats('kitchen')}
        FROM t WHERE kitchen IS NOT NULL GROUP BY 1 ORDER BY 1`.execute(trx)
    ).rows;
    const k = timing(all);
    const kitchen: ServiceKitchen = {
      orders: k.orders,
      medianSeconds: k.median,
      p90Seconds: k.p90,
      notMeasured: all?.missing ?? 0,
      byType: byType.map((r) => ({
        type: r.type,
        orders: r.measured,
        medianSeconds: r.median,
        p90Seconds: r.p90,
        notMeasured: r.missing,
      })),
      byHour: byHour.map((r) => ({
        hour: r.hour,
        orders: r.measured,
        medianSeconds: r.median,
        p90Seconds: r.p90,
      })),
    };

    const [pickupRow] = (
      await sql<StatRow & { total: number }>`
        WITH t AS (${timed})
        SELECT count(*)::int AS total, ${stats('handover')} FROM t WHERE type = 'PICKUP'`.execute(
        trx,
      )
    ).rows;
    const pickup: ServicePickup | null =
      (pickupRow?.total ?? 0) === 0
        ? null
        : {
            orders: pickupRow?.measured ?? 0,
            medianSeconds: pickupRow?.median ?? null,
            p90Seconds: pickupRow?.p90 ?? null,
            notMeasured: pickupRow?.missing ?? 0,
          };

    // Delivered orders: the run that delivered each one (a failed trip has no delivered_at).
    // Wait is from the last time it was ready before that trip left (a retry is ready again).
    // Used after `WITH t AS (timed)`.
    const delivered = sql`
      SELECT t.id, r.employee_id,
             CASE WHEN ready.at <= r.departed_at
               THEN extract(epoch FROM r.departed_at - ready.at)::float8 END AS wait,
             CASE WHEN s.delivered_at >= r.departed_at
               THEN extract(epoch FROM s.delivered_at - r.departed_at)::float8 END AS road,
             CASE WHEN s.delivered_at >= t.fired
               THEN extract(epoch FROM s.delivered_at - t.fired)::float8 END AS door
      FROM t
      JOIN delivery_run_stops s ON s.order_id = t.id AND s.location_id = ${locationId}
        AND s.delivered_at IS NOT NULL
      JOIN delivery_runs r ON r.id = s.run_id AND r.location_id = ${locationId}
      LEFT JOIN LATERAL (
        SELECT max(e.occurred_at) AS at FROM order_events e
        WHERE e.order_id = t.id AND e.location_id = ${locationId}
          AND e.type IN ('OrderReady', 'OrderDeliveryRetryAuthorized')
          AND e.occurred_at <= r.departed_at) ready ON true
      WHERE t.type = 'DELIVERY'`;
    const [deliveryRow] = (
      await sql<{
        total: number;
        deliveries: number;
        late: number;
        wait_median: number | null;
        wait_p90: number | null;
        road_median: number | null;
        road_p90: number | null;
        door_median: number | null;
        door_p90: number | null;
      }>`
        WITH t AS (${timed}), d AS (${delivered})
        SELECT (SELECT count(*) FROM t WHERE type = 'DELIVERY')::int AS total,
               count(*)::int AS deliveries,
               count(*) FILTER (WHERE door > ${lateSeconds})::int AS late,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait))::int AS wait_median,
               round(percentile_cont(0.9) WITHIN GROUP (ORDER BY wait))::int AS wait_p90,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY road))::int AS road_median,
               round(percentile_cont(0.9) WITHIN GROUP (ORDER BY road))::int AS road_p90,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY door))::int AS door_median,
               round(percentile_cont(0.9) WITHIN GROUP (ORDER BY door))::int AS door_p90
        FROM d`.execute(trx)
    ).rows;
    const total = deliveryRow?.total ?? 0;
    const deliveries = deliveryRow?.deliveries ?? 0;
    const late = deliveryRow?.late ?? 0;
    const delivery: ServiceDelivery | null =
      total === 0 || deliveryRow === undefined
        ? null
        : {
            deliveries,
            notMeasured: total - deliveries,
            waitMedianSeconds: deliveryRow.wait_median,
            waitP90Seconds: deliveryRow.wait_p90,
            roadMedianSeconds: deliveryRow.road_median,
            roadP90Seconds: deliveryRow.road_p90,
            doorMedianSeconds: deliveryRow.door_median,
            doorP90Seconds: deliveryRow.door_p90,
            lateThresholdSeconds: lateSeconds,
            late,
            lateBps: deliveries === 0 ? 0 : roundHalfUp(late * 10_000, deliveries),
          };

    // Display name only. No tips: the hub ties a tip to a driver only for card-reader
    // payments, which are switched off (ADR-0014); Credit is recorded without its tip.
    const drivers: ServiceDriverRow[] = (
      await sql<{
        employee_id: string;
        name: string | null;
        deliveries: number;
        road: number | null;
        door: number | null;
      }>`
        WITH t AS (${timed}), d AS (${delivered})
        SELECT d.employee_id, e.display_name AS name, count(*)::int AS deliveries,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d.road))::int AS road,
               round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d.door))::int AS door
        FROM d LEFT JOIN employees e ON e.id = d.employee_id AND e.location_id = ${locationId}
        GROUP BY d.employee_id, e.display_name`.execute(trx)
    ).rows
      .map((r) => ({
        employeeId: r.employee_id,
        name: r.name ?? 'Unknown driver',
        deliveries: r.deliveries,
        roadMedianSeconds: r.road,
        doorMedianSeconds: r.door,
      }))
      .sort((a, b) => b.deliveries - a.deliveries || a.name.localeCompare(b.name));

    return ServiceReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: generatedAt.toISOString(),
      kitchen,
      delivery,
      drivers,
      pickup,
    });
  }
}

/** a / b rounded half away from zero, in integers (a >= 0, b > 0). */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(a / b);
  return 2 * (a - q * b) >= b ? q + 1 : q;
}
