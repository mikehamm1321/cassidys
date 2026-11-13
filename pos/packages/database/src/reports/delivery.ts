import { sql, type Transaction } from 'kysely';
import {
  DELIVERY_LATE_LIST_LIMIT,
  DeliveryReportSchema,
  DeliveryResolutionSchema,
  type DeliveryDistanceBand,
  type DeliveryDriverRow,
  type DeliveryHourRow,
  type DeliveryLateRow,
  type DeliveryReport,
  type DeliveryZoneRow,
} from '@cassidys/contracts';
import { straightLineMeters } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';

type Trx = Transaction<Database>;
interface Range {
  from: string;
  to: string;
}
export interface ShopPosition {
  latitude: number;
  longitude: number;
}

const MINUTE_MS = 60_000;
/** A statute mile in meters, as the delivery zones measure it. */
const MILE_METERS = 1609.344;
/** Nearest first. */
const BANDS: readonly DeliveryDistanceBand[] = ['UNDER_1', 'FROM_1_TO_2', 'FROM_2_TO_3', 'OVER_3'];

/** Straight-line distance band: under 1 mile, 1 to under 2, 2 to under 3, 3 or more. */
export function distanceBand(meters: number): DeliveryDistanceBand {
  if (meters < MILE_METERS) return 'UNDER_1';
  if (meters < 2 * MILE_METERS) return 'FROM_1_TO_2';
  if (meters < 3 * MILE_METERS) return 'FROM_2_TO_3';
  return 'OVER_3';
}

/** One counted delivery order with what the report needs of it. */
interface Delivery {
  id: string;
  displayNumber: number | null;
  businessDate: string;
  net: number;
  fee: number;
  promisedAt: Date | null;
  deliveredAt: Date | null;
  /** Whole seconds, null when not measured (not delivered, or a step out of order). */
  road: number | null;
  door: number | null;
  runId: string | null;
  employeeId: string | null;
  driverName: string | null;
  hour: number | null;
  zone: { id: string; name: string } | null;
  position: ShopPosition | null;
}

/** Promised against delivered for a group of deliveries. */
class Tally {
  deliveries = 0;
  net = 0;
  fee = 0;
  measured = 0;
  onTime = 0;
  lateSeconds = 0;
  doorSum = 0;
  doorCount = 0;
  roadSum = 0;
  roadCount = 0;

  add(d: Delivery): void {
    this.deliveries += 1;
    this.net += d.net;
    this.fee += d.fee;
    if (d.door !== null) {
      this.doorSum += d.door;
      this.doorCount += 1;
    }
    if (d.road !== null) {
      this.roadSum += d.road;
      this.roadCount += 1;
    }
    const past = pastPromise(d);
    if (past === null) return;
    this.measured += 1;
    if (past <= 0) this.onTime += 1;
    else this.lateSeconds += Math.ceil(past / 1000);
  }

  get late(): number {
    return this.measured - this.onTime;
  }

  group() {
    return {
      deliveries: this.deliveries,
      netCents: this.net,
      measured: this.measured,
      onTimeBps: this.measured === 0 ? null : roundHalfUp(this.onTime * 10_000, this.measured),
      doorAverageSeconds: this.doorCount === 0 ? null : roundHalfUp(this.doorSum, this.doorCount),
    };
  }
}

/** Milliseconds past the promise (0 or less is on time), or null when not measured. */
function pastPromise(d: Delivery): number | null {
  if (d.promisedAt === null || d.deliveredAt === null) return null;
  return d.deliveredAt.getTime() - d.promisedAt.getTime();
}

/**
 * Wave 16 (w53): the delivery report. Read only, in one repeatable-read snapshot. Counts as
 * the sales report counts; times as the service report times them (the delivered stop, the
 * run it went out on, the order's first OrderFired); hours as the sales report's hourly
 * section finds them (the order's first OrderSubmitted, in the shop's time zone). The zone
 * and position are the hub's delivery evidence on the order's newest revision.
 */
export class DeliveryReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: Range,
    generatedAt: Date,
    shop?: ShopPosition,
  ): Promise<DeliveryReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt, shop));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: Range,
    generatedAt: Date,
    shop: ShopPosition | undefined,
  ): Promise<DeliveryReport> {
    const { timezone: timeZone } = await trx
      .selectFrom('locations')
      .select('timezone')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const counted = sql`
      SELECT o.id, o.display_number, o.business_date, o.fulfillment_type, o.promised_at,
             o.subtotal_cents - o.discount_cents AS net
      FROM orders o
      WHERE o.location_id = ${locationId}
        AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')`;
    const [all] = (
      await sql<{ net: string | null }>`
        WITH c AS (${counted}) SELECT sum(net) AS net FROM c`.execute(trx)
    ).rows;
    const allNet = n(all?.net);

    const rows = (
      await sql<{
        id: string;
        display_number: number | null;
        business_date: string;
        promised_at: Date | null;
        net: string;
        fee: string | null;
        sent: Date | null;
        fired: Date | null;
        delivered_at: Date | null;
        departed_at: Date | null;
        run_id: string | null;
        employee_id: string | null;
        driver_name: string | null;
        hour: number | null;
        delivery: unknown;
      }>`
        WITH c AS (${counted})
        SELECT c.id, c.display_number, c.business_date::text AS business_date, c.promised_at,
               c.net, ev.sent, ev.fired, d.delivered_at, d.departed_at, d.run_id,
               d.employee_id, e.display_name AS driver_name,
               extract(hour FROM ev.sent AT TIME ZONE ${timeZone})::int AS hour,
               rv.snapshot->'delivery' AS delivery,
               (SELECT sum((f->>'cents')::bigint)
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(rv.snapshot->'quote'->'fees') = 'array'
                      THEN rv.snapshot->'quote'->'fees' ELSE '[]'::jsonb END) f
                  WHERE f->>'kind' = 'DELIVERY') AS fee
        FROM c
        CROSS JOIN LATERAL (
          SELECT snapshot FROM order_revisions
          WHERE order_id = c.id ORDER BY revision DESC LIMIT 1
        ) rv
        LEFT JOIN LATERAL (
          SELECT min(x.occurred_at) FILTER (WHERE x.type = 'OrderSubmitted') AS sent,
                 min(x.occurred_at) FILTER (WHERE x.type = 'OrderFired') AS fired
          FROM order_events x
          WHERE x.order_id = c.id AND x.location_id = ${locationId}
            AND x.type IN ('OrderSubmitted', 'OrderFired')
        ) ev ON true
        LEFT JOIN LATERAL (
          SELECT s.delivered_at, s.run_id, r.departed_at, r.employee_id
          FROM delivery_run_stops s
          JOIN delivery_runs r ON r.id = s.run_id AND r.location_id = ${locationId}
          WHERE s.order_id = c.id AND s.location_id = ${locationId}
            AND s.delivered_at IS NOT NULL
          ORDER BY s.delivered_at DESC LIMIT 1
        ) d ON true
        LEFT JOIN employees e ON e.id = d.employee_id AND e.location_id = ${locationId}
        WHERE c.fulfillment_type = 'DELIVERY'
        ORDER BY c.business_date, c.id`.execute(trx)
    ).rows;

    const seconds = (later: Date | null, earlier: Date | null): number | null =>
      later === null || earlier === null || later.getTime() < earlier.getTime()
        ? null // A step out of order (a device clock behind) is not measured.
        : Math.round((later.getTime() - earlier.getTime()) / 1000);
    const deliveries: Delivery[] = rows.map((r) => {
      const evidence = DeliveryResolutionSchema.safeParse(r.delivery);
      const zone =
        evidence.success && evidence.data.eligibility.status === 'MATCH'
          ? { id: evidence.data.eligibility.zoneId, name: evidence.data.eligibility.zoneName }
          : null;
      const position =
        evidence.success && evidence.data.location?.status === 'MATCH'
          ? evidence.data.location.coordinates
          : null;
      return {
        id: r.id,
        displayNumber: r.display_number,
        businessDate: r.business_date,
        net: n(r.net),
        fee: n(r.fee),
        promisedAt: r.promised_at,
        deliveredAt: r.delivered_at,
        road: seconds(r.delivered_at, r.departed_at),
        door: seconds(r.delivered_at, r.fired),
        runId: r.run_id,
        employeeId: r.employee_id,
        driverName: r.driver_name,
        hour: r.hour,
        zone,
        position,
      };
    });

    const total = new Tally();
    for (const d of deliveries) total.add(d);

    // The late list: order number and times only.
    const late: DeliveryLateRow[] = deliveries
      .flatMap((d) => {
        const past = pastPromise(d);
        if (past === null || past <= 0 || d.promisedAt === null || d.deliveredAt === null)
          return [];
        return [
          {
            orderId: d.id,
            displayNumber: d.displayNumber,
            businessDate: d.businessDate,
            promisedAt: d.promisedAt.toISOString(),
            deliveredAt: d.deliveredAt.toISOString(),
            minutesLate: Math.ceil(past / MINUTE_MS),
          },
        ];
      })
      .sort(
        (a, b) =>
          b.minutesLate - a.minutesLate ||
          a.promisedAt.localeCompare(b.promisedAt) ||
          a.orderId.localeCompare(b.orderId),
      )
      .slice(0, DELIVERY_LATE_LIST_LIMIT);

    // Drivers: the deliveries each one delivered, and the trips they went out on.
    const byDriver = new Map<string, { name: string; tally: Tally; runs: Set<string> }>();
    for (const d of deliveries) {
      if (d.employeeId === null || d.deliveredAt === null) continue;
      let seen = byDriver.get(d.employeeId);
      if (seen === undefined) {
        seen = { name: d.driverName ?? 'Unknown driver', tally: new Tally(), runs: new Set() };
        byDriver.set(d.employeeId, seen);
      }
      seen.tally.add(d);
      if (d.runId !== null) seen.runs.add(d.runId);
    }
    const drivers: DeliveryDriverRow[] = [...byDriver.entries()]
      .map(([employeeId, v]) => {
        const g = v.tally.group();
        return {
          employeeId,
          name: v.name,
          deliveries: g.deliveries,
          runs: v.runs.size,
          stopsPerRunHundredths:
            v.runs.size === 0 ? 0 : roundHalfUp(g.deliveries * 100, v.runs.size),
          roadAverageSeconds:
            v.tally.roadCount === 0 ? null : roundHalfUp(v.tally.roadSum, v.tally.roadCount),
          doorAverageSeconds: g.doorAverageSeconds,
          measured: g.measured,
          onTimeBps: g.onTimeBps,
        };
      })
      .sort((a, b) => b.deliveries - a.deliveries || a.name.localeCompare(b.name));

    // Zones: the zone recorded with the order; its name from the newest order in it.
    const byZone = new Map<string, { zoneId: string | null; name: string; tally: Tally }>();
    for (const d of deliveries) {
      const key = d.zone?.id ?? '';
      let seen = byZone.get(key);
      if (seen === undefined) {
        seen = { zoneId: d.zone?.id ?? null, name: '', tally: new Tally() };
        byZone.set(key, seen);
      }
      seen.name = d.zone?.name ?? 'No zone recorded';
      seen.tally.add(d);
    }
    const zones: DeliveryZoneRow[] = [...byZone.values()]
      .map((z) => ({ zoneId: z.zoneId, name: z.name, feeCents: z.tally.fee, ...z.tally.group() }))
      .sort(
        (a, b) =>
          Number(a.zoneId === null) - Number(b.zoneId === null) ||
          b.deliveries - a.deliveries ||
          a.name.localeCompare(b.name),
      );

    // Distances: straight-line miles from the shop, for orders with a stored position.
    const bands = new Map(BANDS.map((b) => [b, new Tally()]));
    let noPosition = 0;
    for (const d of deliveries) {
      if (shop === undefined || d.position === null) {
        noPosition += 1;
        continue;
      }
      bands.get(distanceBand(straightLineMeters(shop, d.position)))?.add(d);
    }

    // Hours: when each order was sent; an order never sent has no hour.
    const byHour = new Map<number, Tally>();
    for (const d of deliveries) {
      if (d.hour === null) continue;
      const tally = byHour.get(d.hour) ?? new Tally();
      tally.add(d);
      byHour.set(d.hour, tally);
    }
    const hours: DeliveryHourRow[] = [...byHour.entries()]
      .sort(([a], [b]) => a - b)
      .map(([hour, t]) => ({ hour, ...t.group() }));

    const g = total.group();
    return DeliveryReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: generatedAt.toISOString(),
      totals: {
        deliveries: g.deliveries,
        netCents: g.netCents,
        shareBps: allNet === 0 ? 0 : roundHalfUp(g.netCents * 10_000, allNet),
        allNetCents: allNet,
        feeCents: total.fee,
        averageCents: g.deliveries === 0 ? 0 : roundHalfUp(g.netCents, g.deliveries),
      },
      promise: {
        measured: total.measured,
        notMeasured: total.deliveries - total.measured,
        onTime: total.onTime,
        late: total.late,
        onTimeBps: g.onTimeBps,
        averageLateSeconds: total.late === 0 ? null : roundHalfUp(total.lateSeconds, total.late),
      },
      late,
      drivers,
      zones,
      distances: {
        shopKnown: shop !== undefined,
        noPosition,
        rows: BANDS.map((band) => ({
          band,
          ...(bands.get(band) ?? new Tally()).group(),
        })),
      },
      hours,
    });
  }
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
