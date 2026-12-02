import { sql, type Transaction } from 'kysely';
import {
  HourlyReportSchema,
  MenuDocumentSchema,
  type FulfillmentType,
  type HourlyHalf,
  type HourlyReport,
  type MenuDocument,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { countedOrder } from './counted';
import { groupOf } from './group-sizes';

type Trx = Transaction<Database>;
interface Range {
  from: string;
  to: string;
}

/** Pickup, delivery, dine-in, then catering: the order types' order in every list. */
const TYPES: readonly FulfillmentType[] = ['PICKUP', 'DELIVERY', 'DINE_IN', 'CATERING'];
const DAY_MINUTES = 1440;

interface Halves {
  first: { count: number; net: number };
  second: { count: number; net: number };
}
const halves = (): Halves => ({ first: { count: 0, net: 0 }, second: { count: 0, net: 0 } });
const half = (h: { count: number; net: number }): HourlyHalf => ({
  count: h.count,
  netCents: h.net,
});

/**
 * RPT-S3: the hour-by-hour report (SelbySoft's "Time Period"); `HourlyReportSchema` in the
 * contracts says what counts. Read only, in one repeatable-read snapshot. The hour an order
 * was sent is found exactly as the sales report's hourly section and the summary's dayparts
 * find it (the first OrderSubmitted, in the shop's time zone); the menu group as the summary
 * finds it (`group-sizes.ts`), so the hours add up to both.
 */
export class HourlyReportStore {
  constructor(private readonly db: Db) {}

  async report(locationId: string, range: Range, generatedAt: Date): Promise<HourlyReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: Range,
    generatedAt: Date,
  ): Promise<HourlyReport> {
    const location = await trx
      .selectFrom('locations')
      .select(['timezone', 'business_day_cutoff'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const tz = location.timezone;
    const counted = sql`
      WITH c AS (
        SELECT o.id, o.menu_version_id, o.fulfillment_type, o.subtotal_cents, o.discount_cents
        FROM orders o
        WHERE ${countedOrder('o', locationId, range)}
      ),
      sent AS (
        SELECT e.order_id, min(e.occurred_at) AS at
        FROM order_events e JOIN c ON c.id = e.order_id
        WHERE e.type = 'OrderSubmitted'
        GROUP BY e.order_id
      )`;
    // Orders by order type, hour and half hour; a never-sent order has no hour (untimed).
    const orders = (
      await sql<{
        type: FulfillmentType;
        hour: number | null;
        late: boolean | null;
        orders: string;
        net: string;
      }>`
        ${counted}
        SELECT c.fulfillment_type AS type,
               extract(hour FROM sent.at AT TIME ZONE ${tz})::int AS hour,
               extract(minute FROM sent.at AT TIME ZONE ${tz}) >= 30 AS late,
               count(*) AS orders, sum(c.subtotal_cents - c.discount_cents) AS net
        FROM c LEFT JOIN sent ON sent.order_id = c.id
        GROUP BY 1, 2, 3`.execute(trx)
    ).rows;
    // Lines by the menu they were priced on, item, order type, hour and half hour.
    const lines = (
      await sql<{
        menuVersionId: string;
        itemId: string;
        type: FulfillmentType;
        hour: number | null;
        late: boolean | null;
        quantity: string;
        net: string;
      }>`
        ${counted}
        SELECT c.menu_version_id AS "menuVersionId", l.menu_item_id AS "itemId",
               c.fulfillment_type AS type,
               extract(hour FROM sent.at AT TIME ZONE ${tz})::int AS hour,
               extract(minute FROM sent.at AT TIME ZONE ${tz}) >= 30 AS late,
               sum(l.quantity) AS quantity, sum(l.extended_cents - l.discount_cents) AS net
        FROM c JOIN order_lines l ON l.order_id = c.id
        LEFT JOIN sent ON sent.order_id = c.id
        GROUP BY 1, 2, 3, 4, 5`.execute(trx)
    ).rows;

    const total = { orders: 0, net: 0 };
    const untimed = { orders: 0, net: 0 };
    interface Hour {
      orders: number;
      net: number;
      halves: Halves;
      tickets: Map<FulfillmentType, { orders: number; net: number; halves: Halves }>;
      groups: Map<string, Map<FulfillmentType, { units: number; net: number; halves: Halves }>>;
    }
    const hours = new Map<number, Hour>();
    const hourOf = (h: number): Hour => {
      let seen = hours.get(h);
      if (seen === undefined) {
        seen = { orders: 0, net: 0, halves: halves(), tickets: new Map(), groups: new Map() };
        hours.set(h, seen);
      }
      return seen;
    };
    for (const row of orders) {
      const count = n(row.orders);
      const net = n(row.net);
      total.orders += count;
      total.net += net;
      if (row.hour === null) {
        untimed.orders += count;
        untimed.net += net;
        continue;
      }
      const h = hourOf(row.hour);
      const side = row.late === true ? 'second' : 'first';
      h.orders += count;
      h.net += net;
      h.halves[side].count += count;
      h.halves[side].net += net;
      const t = h.tickets.get(row.type) ?? { orders: 0, net: 0, halves: halves() };
      t.orders += count;
      t.net += net;
      t.halves[side].count += count;
      t.halves[side].net += net;
      h.tickets.set(row.type, t);
    }

    // Menu groups: named from the newest menu they were sold on; units over the whole range
    // (untimed lines included) for each group's share.
    const menus = new Map<
      string,
      { doc: Pick<MenuDocument, 'items' | 'categories'>; version: number }
    >();
    const menuOf = async (id: string) => {
      const hit = menus.get(id);
      if (hit !== undefined) return hit;
      const row = await trx
        .selectFrom('menu_versions')
        .select(['document', 'version'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const doc = MenuDocumentSchema.parse(row.document);
      const menu = { doc: { items: doc.items, categories: doc.categories }, version: row.version };
      menus.set(id, menu);
      return menu;
    };
    const groups = new Map<
      string,
      { categoryId: string | null; name: string; version: number; units: number }
    >();
    for (const row of lines) {
      const menu = await menuOf(row.menuVersionId);
      const group = groupOf(menu.doc, row.itemId);
      const key = group.categoryId ?? '';
      const quantity = n(row.quantity);
      const net = n(row.net);
      const g = groups.get(key);
      if (g === undefined) groups.set(key, { ...group, version: menu.version, units: quantity });
      else {
        g.units += quantity;
        if (group.categoryId !== null && menu.version > g.version) {
          g.name = group.name;
          g.version = menu.version;
        }
      }
      if (row.hour === null) continue;
      const h = hourOf(row.hour);
      const side = row.late === true ? 'second' : 'first';
      const byType =
        h.groups.get(key) ??
        new Map<FulfillmentType, { units: number; net: number; halves: Halves }>();
      const cell = byType.get(row.type) ?? { units: 0, net: 0, halves: halves() };
      cell.units += quantity;
      cell.net += net;
      cell.halves[side].count += quantity;
      cell.halves[side].net += net;
      byType.set(row.type, cell);
      h.groups.set(key, byType);
    }

    const cutoff = clockMinutes(location.business_day_cutoff.slice(0, 5));
    // By the hour's last minute, so an hour the cutoff cuts in two (a 4:30 cutoff) comes first.
    const fromCutoff = (hour: number) =>
      (((hour * 60 + 59 - cutoff) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
    const typeOrder = (a: FulfillmentType, b: FulfillmentType) =>
      TYPES.indexOf(a) - TYPES.indexOf(b);
    return HourlyReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: tz,
      generatedAt: generatedAt.toISOString(),
      totals: { orders: total.orders, netCents: total.net },
      untimed: { orders: untimed.orders, netCents: untimed.net },
      hours: [...hours.entries()]
        .sort(([a], [b]) => fromCutoff(a) - fromCutoff(b))
        .map(([hour, h]) => ({
          hour,
          orders: h.orders,
          netCents: h.net,
          shareBps: share(h.net, total.net),
          first: half(h.halves.first),
          second: half(h.halves.second),
          groups: [...h.groups.entries()]
            .map(([key, byType]) => {
              const g = groups.get(key) ?? {
                categoryId: null,
                name: 'Other',
                version: 0,
                units: 0,
              };
              const net = [...byType.values()].reduce((s, c) => s + c.net, 0);
              return { g, net, byType };
            })
            .sort((a, b) => b.net - a.net || a.g.name.localeCompare(b.g.name))
            .flatMap(({ g, byType }) =>
              [...byType.entries()]
                .sort(([a], [b]) => typeOrder(a, b))
                .map(([type, c]) => ({
                  categoryId: g.categoryId,
                  name: g.name,
                  fulfillmentType: type,
                  units: c.units,
                  netCents: c.net,
                  unitShareBps: share(c.units, g.units),
                  first: half(c.halves.first),
                  second: half(c.halves.second),
                })),
            ),
          tickets: [...h.tickets.entries()]
            .sort(([a], [b]) => typeOrder(a, b))
            .map(([type, t]) => ({
              fulfillmentType: type,
              orders: t.orders,
              netCents: t.net,
              averageCents: t.orders === 0 ? 0 : roundHalfUp(t.net, t.orders),
              first: half(t.halves.first),
              second: half(t.halves.second),
            })),
        })),
    });
  }
}

/** "04:00" → 240. */
function clockMinutes(time: string): number {
  const [h, m] = time.split(':');
  return Number(h ?? 0) * 60 + Number(m ?? 0);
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
