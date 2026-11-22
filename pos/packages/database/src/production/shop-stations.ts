import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  type CounterItem,
  type MenuDocument,
  type QuoteOk,
} from '@cassidys/contracts';
import type { Kysely, Selectable } from 'kysely';
import type { Database, RoutingRulesTable } from '../schema';
import type { StationConfig } from './hardware-config';

/**
 * A station's name as a key: "Make line" and "make_line" are both `make_line`. A menu
 * category's `kitchenStation` is matched against this key.
 */
export function stationKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Owner 2026-11-14: "1 delivery drivers" printer. The station with this key prints the
 * driver's receipt for every delivery order (the whole order, drinks too, with the customer's
 * details) instead of a kitchen ticket; routes do not apply to it.
 */
export const DRIVERS_STATION_KEY = 'drivers';

export const isDriversStation = (station: { name: string }): boolean =>
  stationKey(station.name) === DRIVERS_STATION_KEY;

/** Categories whose lines print on the receipts only, never in the kitchen. */
export const RECEIPT_ONLY_CATEGORY_IDS: readonly string[] = ['drinks'];
/**
 * THE marker for "not made in the kitchen: added up front" (owner 2026-11-22, Q-78): a menu
 * category whose `kitchenStation` is `none` (any case or spacing). Its lines and free items go
 * on no kitchen ticket or kitchen screen unless a route names the category or the item; they
 * print on the receipt and the driver's slip and show on the counter's order board. Salads,
 * sides and drinks at Cassidy's. The back office sets it by typing `none` in "Kitchen station".
 */
export const RECEIPT_ONLY_STATION = 'none';
export const FRONT_OF_HOUSE_STATION = RECEIPT_ONLY_STATION;

/**
 * True only for Beverages (`drinks`) or a category marked `kitchenStation: "none"`. A blank
 * kitchenStation is not a marker: the admin leaves it blank, and food must still reach a
 * kitchen printer.
 */
export function receiptOnlyCategory(categoryId: string, kitchenStation: string): boolean {
  return (
    RECEIPT_ONLY_CATEGORY_IDS.includes(categoryId) ||
    stationKey(kitchenStation) === RECEIPT_ONLY_STATION
  );
}

/** What routing needs to know: the menu's categories, the stations turned on, their routes. */
export interface StationRoutes {
  menu: Pick<MenuDocument, 'items' | 'categories'>;
  /** Enabled kitchen stations (not Drivers), in printer-file order. */
  kitchen: readonly { id: string; name: string }[];
  /** Enabled routes; only those on a station in `kitchen` count. */
  rules: readonly Pick<Selectable<RoutingRulesTable>, 'station_id' | 'target_type' | 'target_id'>[];
}

/**
 * The hub's one answer to "who makes this item" (routing, the driver's slip and the board's
 * counter list all ask it). A route naming the item or its category wins, front-of-house or
 * not; ALL means all kitchen food, never a front-of-house category. Unrouted food goes to its
 * category's kitchenStation, else the first station (owner 2026-11-14: never sent nowhere).
 */
export function stationRouting(routes: StationRoutes): {
  /** The kitchen station ids that make the item ([]: added up front, or no station on). */
  stationsFor: (itemId: string) => string[];
  /** True when no kitchen station makes it: the counter adds it to the order. */
  frontOfHouse: (itemId: string) => boolean;
} {
  const categories = new Map(routes.menu.items.map((item) => [item.id, item.categoryId]));
  const categoryStation = new Map(routes.menu.categories.map((c) => [c.id, c.kitchenStation]));
  const kitchenIds = new Set(routes.kitchen.map((st) => st.id));
  const rules = routes.rules.filter((rule) => kitchenIds.has(rule.station_id));
  const decide = (itemId: string) => {
    const categoryId = categories.get(itemId);
    const wanted = categoryId === undefined ? '' : (categoryStation.get(categoryId) ?? '');
    const front = categoryId !== undefined && receiptOnlyCategory(categoryId, wanted);
    const named = routes.kitchen
      .filter((station) =>
        rules.some(
          (rule) =>
            rule.station_id === station.id &&
            ((rule.target_type === 'ALL' && !front) ||
              (rule.target_type === 'ITEM' && rule.target_id === itemId) ||
              (rule.target_type === 'CATEGORY' && rule.target_id === categoryId)),
        ),
      )
      .map((st) => st.id);
    return { front, wanted, named };
  };
  return {
    stationsFor: (itemId) => {
      const { front, wanted, named } = decide(itemId);
      if (named.length > 0 || front) return named;
      const fallback =
        routes.kitchen.find((st) => stationKey(st.name) === stationKey(wanted)) ??
        routes.kitchen[0];
      return fallback === undefined ? [] : [fallback.id];
    },
    frontOfHouse: (itemId) => {
      const { front, named } = decide(itemId);
      return front && named.length === 0;
    },
  };
}

/** The location's enabled kitchen stations and routes, and the order's menu (absent: none). */
export async function loadStationRoutes(
  db: Pick<Kysely<Database>, 'selectFrom'>,
  locationId: string,
  menuVersionIds: readonly string[],
): Promise<{ routes: (menuVersionId: string) => StationRoutes | undefined }> {
  const stations = await db
    .selectFrom('kitchen_stations')
    .select(['id', 'name'])
    .where('location_id', '=', locationId)
    .where('enabled', '=', true)
    .orderBy('sort')
    .orderBy('id')
    .execute();
  const rules = await db
    .selectFrom('routing_rules')
    .select(['station_id', 'target_type', 'target_id'])
    .where('location_id', '=', locationId)
    .where('enabled', '=', true)
    .execute();
  const ids = [...new Set(menuVersionIds)];
  const menus = ids.length
    ? await db
        .selectFrom('menu_versions')
        .select(['id', 'document'])
        .where('location_id', '=', locationId)
        .where('id', 'in', ids)
        .execute()
    : [];
  const kitchen = stations.filter((st) => !isDriversStation(st));
  const parsed = new Map<string, StationRoutes>();
  for (const row of menus) {
    const menu = MenuDocumentSchema.safeParse(row.document);
    if (menu.success) parsed.set(row.id, { menu: menu.data, kitchen, rules });
  }
  return { routes: (id) => parsed.get(id) };
}

/**
 * Q-78: what the person up front adds to the bag: each line no kitchen station makes, then
 * every free item (none may be left off: the free ranch is never on a kitchen ticket).
 */
export function counterItems(
  quote: Pick<QuoteOk, 'lines' | 'complimentary'>,
  routes: StationRoutes,
): CounterItem[] {
  const { frontOfHouse } = stationRouting(routes);
  const items: CounterItem[] = [];
  for (const line of quote.lines) {
    if (!frontOfHouse(line.itemId)) continue;
    const details = [
      ...line.kitchen.modifiers.map((m) =>
        m.portion === 'WHOLE' ? m.label : `${m.portion}: ${m.label}`,
      ),
      ...(line.kitchen.note ? [`NOTE: ${line.kitchen.note}`] : []),
    ];
    items.push({
      quantity: line.quantity,
      name: line.kitchen.name,
      ...(details.length > 0 ? { details } : {}),
    });
  }
  for (const free of quote.complimentary)
    if (!free.declined && free.quantity > 0)
      items.push({ quantity: free.quantity, name: free.label, free: true });
  return items;
}

/**
 * True when some line (or free item naming a menu item) goes to a kitchen station. False:
 * nothing to make, so the order is ready for the counter as soon as it is sent (Q-78).
 */
export function hasKitchenFood(
  quote: Pick<QuoteOk, 'lines' | 'complimentary'>,
  routes: StationRoutes,
): boolean {
  const { frontOfHouse } = stationRouting(routes);
  return (
    quote.lines.some((line) => !frontOfHouse(line.itemId)) ||
    quote.complimentary.some(
      (free) =>
        !free.declined &&
        free.quantity > 0 &&
        free.itemId !== undefined &&
        !frontOfHouse(free.itemId),
    )
  );
}

/**
 * Owner 2026-11-14: "3 kitchen printers: 1 pizza make line, 1 delivery drivers, and 1 for
 * appetizers". The default routes (Cassidy's menu category ids): pizzas to the make line, every
 * other food to appetizers, drinks to no kitchen printer (they print on the receipts only:
 * the Beverages category has no route and no `kitchenStation`). Appetizers is listed first:
 * the first station also takes any food that no route names (a new category).
 */
export function shopStations(printers: {
  makeLine: string;
  appetizers: string;
  drivers: string;
}): StationConfig[] {
  const category = (id: string) => ({ type: 'CATEGORY' as const, id });
  return [
    {
      name: 'Appetizers',
      mode: 'PAPER',
      printer: printers.appetizers,
      routes: ['appetizers', 'sandwiches'].map(category),
    },
    {
      name: 'Make line',
      mode: 'PAPER',
      printer: printers.makeLine,
      routes: ['pizza', 'specialty_pizza'].map(category),
    },
    { name: 'Drivers', mode: 'PAPER', printer: printers.drivers, routes: [] },
  ];
}

/** Orders the counter still hands over: sent or waiting, not yet picked up or out. */
export const COUNTER_LIST_STATUSES: readonly string[] = ['ACCEPTED', 'IN_PRODUCTION', 'READY'];

/** The board's counter list for these orders (their current revision); none: not in the map. */
export async function counterItemsFor(
  db: Pick<Kysely<Database>, 'selectFrom'>,
  locationId: string,
  orderIds: readonly string[],
): Promise<Map<string, CounterItem[]>> {
  const out = new Map<string, CounterItem[]>();
  if (orderIds.length === 0) return out;
  const rows = await db
    .selectFrom('orders as o')
    .innerJoin('order_revisions as r', (join) =>
      join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
    )
    .select(['o.id', 'r.snapshot'])
    .where('o.location_id', '=', locationId)
    .where('o.id', 'in', [...orderIds])
    .execute();
  const orders = rows.flatMap((row) => {
    const parsed = OrderSnapshotSchema.safeParse(row.snapshot);
    return parsed.success && parsed.data.quote.ok
      ? [{ id: row.id, menuVersionId: parsed.data.menuVersionId, quote: parsed.data.quote }]
      : [];
  });
  const { routes } = await loadStationRoutes(
    db,
    locationId,
    orders.map((o) => o.menuVersionId),
  );
  for (const order of orders) {
    const r = routes(order.menuVersionId);
    const items = r === undefined ? [] : counterItems(order.quote, r);
    if (items.length > 0) out.set(order.id, items);
  }
  return out;
}

/** Does this priced order give a kitchen station anything to make? (No menu found: yes.) */
export async function orderHasKitchenFood(
  db: Pick<Kysely<Database>, 'selectFrom'>,
  locationId: string,
  menuVersionId: string,
  quote: Pick<QuoteOk, 'lines' | 'complimentary'>,
): Promise<boolean> {
  const routes = (await loadStationRoutes(db, locationId, [menuVersionId])).routes(menuVersionId);
  return routes === undefined || hasKitchenFood(quote, routes);
}
