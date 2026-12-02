import type { RouteSuggestionKind } from '@cassidys/contracts';

/**
 * M5-T13 delivery route suggestions. Pure and deterministic: the same orders give the same
 * runs whatever order they arrive in. Distances are straight-line (haversine) so this works
 * with no internet and no map provider (Q-34). The result is only a hint; the dispatcher
 * accepts it on the board and departure keeps every existing run and assignment check.
 */
export interface RoutePosition {
  latitude: number;
  longitude: number;
}
export interface RouteOrder {
  id: string;
  displayNumber: number | null;
  /** From the geocoding cache; null when the address has no known position. */
  position: RoutePosition | null;
  promisedAt: Date | null;
  placedAt: Date | null;
  ready: boolean;
  /** Expected ready time for an order still being made; null when unknown. */
  readyAt: Date | null;
}
export interface RouteSuggestSettings {
  /** 1 to 3: a run never holds more than 3 stops. */
  maxStops: number;
  maxSpreadMeters: number;
  maxWaitMinutes: number;
}
export interface SuggestedRun {
  kind: RouteSuggestionKind;
  /** In suggested drop order. */
  orderIds: string[];
  spreadMeters: number;
  /** 0 when every stop is ready; null when a stop's ready time is unknown. */
  waitMinutes: number | null;
  reason: string;
}

// Mean Earth radius, the same one delivery zones use.
const EARTH_RADIUS_METERS = 6371008.8;
const MINUTE_MS = 60_000;

/** A statute mile in metres, as the zone matcher uses. */
const METERS_PER_MILE = 1609.344;

/**
 * N-9: how far apart a run's stops are, for the dispatcher, in miles with one decimal (the
 * shop is in California): "0.5 miles apart", "1.0 mile apart".
 */
export function milesApartText(meters: number): string {
  const miles = (meters / METERS_PER_MILE).toFixed(1);
  return `${miles} ${miles === '1.0' ? 'mile' : 'miles'} apart`;
}

/** Straight-line distance in whole meters (rounded so ties compare exactly). */
export function straightLineMeters(a: RoutePosition, b: RoutePosition): number {
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(Math.max(0, Math.min(1, h)))));
}

const nullsLast = (a: number | null, b: number | null) =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b;
/** Most urgent first: time promised (or placed), then order number, then id. */
function compareOrders(a: RouteOrder, b: RouteOrder): number {
  const due = (o: RouteOrder) => (o.promisedAt ?? o.placedAt)?.getTime() ?? null;
  return (
    nullsLast(due(a), due(b)) ||
    nullsLast(a.displayNumber, b.displayNumber) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

type Placed = Pick<RouteOrder, 'id' | 'position'>;
/** Straight-line distance between two stops; Infinity when either has no known position. */
export function metersApart(a: Placed, b: Placed): number {
  return a.position && b.position ? straightLineMeters(a.position, b.position) : Infinity;
}
/**
 * Same direction: the angle at the shop between the two stops is at most 90 degrees, which by
 * the law of cosines is apart^2 <= fromShop(a)^2 + fromShop(b)^2.
 */
export function sameDirection(shop: RoutePosition, a: Placed, b: Placed): boolean {
  const fromShop = (o: Placed) => (o.position ? straightLineMeters(shop, o.position) : 0);
  return metersApart(a, b) ** 2 <= fromShop(a) ** 2 + fromShop(b) ** 2;
}
/** Most urgent first, the order every tie in grouping and drop order falls back to. */
export function urgencyRank(orders: readonly RouteOrder[]): Map<string, number> {
  return new Map([...orders].sort(compareOrders).map((o, i) => [o.id, i]));
}
/**
 * Drop order: shortest drive from the shop through every stop (no return leg), so the nearer
 * stop goes first; equal lengths keep the more urgent order earlier.
 */
export function dropOrder<T extends Placed>(
  shop: RoutePosition,
  members: readonly T[],
  rank: ReadonlyMap<string, number>,
): T[] {
  let route = [...members],
    routeLength = Infinity;
  for (const candidate of permutations(members)) {
    let length = 0,
      at: RoutePosition = shop;
    for (const stop of candidate) {
      if (stop.position) length += straightLineMeters(at, stop.position);
      at = stop.position ?? at;
    }
    const earlier = () => {
      for (const [i, stop] of candidate.entries()) {
        const diff = (rank.get(stop.id) ?? 0) - (rank.get(route[i]?.id ?? '') ?? 0);
        if (diff !== 0) return diff < 0;
      }
      return false;
    };
    if (length < routeLength || (length === routeLength && earlier())) {
      route = candidate;
      routeLength = length;
    }
  }
  return route;
}

export function suggestRoutes(input: {
  shop: RoutePosition;
  orders: readonly RouteOrder[];
  settings: RouteSuggestSettings;
  now: Date;
}): SuggestedRun[] {
  const { shop, settings, now } = input;
  const { maxStops, maxSpreadMeters, maxWaitMinutes } = settings;
  if (!Number.isInteger(maxStops) || maxStops < 1 || maxStops > 3)
    throw new RangeError('maxStops must be 1, 2 or 3');
  if (new Set(input.orders.map((o) => o.id)).size !== input.orders.length)
    throw new RangeError('Order ids must be unique');
  const sorted = [...input.orders].sort(compareOrders);
  const rank = new Map(sorted.map((o, i) => [o.id, i]));
  const waitMs = (o: RouteOrder) =>
    o.ready ? 0 : o.readyAt ? Math.max(0, o.readyAt.getTime() - now.getTime()) : null;
  const classify = (o: RouteOrder): RouteSuggestionKind | 'GROUPABLE' => {
    const wait = waitMs(o);
    if (wait === null || wait > maxWaitMinutes * MINUTE_MS) return 'NOT_READY';
    // A late order is never held for a partner and never delayed by other drops.
    if (o.promisedAt && o.promisedAt.getTime() < now.getTime()) return 'LATE';
    if (!o.position) return 'NO_POSITION';
    return 'GROUPABLE';
  };
  const kinds = new Map(sorted.map((o) => [o.id, classify(o)]));
  const apart = metersApart;
  const sameWay = (a: RouteOrder, b: RouteOrder) => sameDirection(shop, a, b);
  const minutes = (members: RouteOrder[]) => {
    let most = 0;
    for (const m of members) {
      const wait = waitMs(m);
      if (wait === null) return null;
      most = Math.max(most, wait);
    }
    return Math.ceil(most / MINUTE_MS);
  };

  const assigned = new Set<string>();
  const runs: SuggestedRun[] = [];
  for (const order of sorted) {
    if (assigned.has(order.id)) continue;
    assigned.add(order.id);
    const kind = kinds.get(order.id);
    if (kind !== 'GROUPABLE') {
      const wait = minutes([order]);
      runs.push({
        kind: kind ?? 'NOT_READY',
        orderIds: [order.id],
        spreadMeters: 0,
        waitMinutes: wait,
        reason:
          kind === 'LATE'
            ? 'late, send now'
            : kind === 'NO_POSITION'
              ? 'address not located, send alone'
              : 'not ready yet',
      });
      continue;
    }
    const members = [order];
    while (members.length < maxStops) {
      // Nearest partner that fits every member; earlier rank wins an exact tie.
      let best: RouteOrder | undefined,
        bestDistance = Infinity;
      for (const candidate of sorted) {
        if (assigned.has(candidate.id) || kinds.get(candidate.id) !== 'GROUPABLE') continue;
        let farthest = 0;
        const fits = members.every((m) => {
          const d = apart(candidate, m);
          farthest = Math.max(farthest, d);
          return d <= maxSpreadMeters && sameWay(candidate, m);
        });
        if (fits && farthest < bestDistance) {
          best = candidate;
          bestDistance = farthest;
        }
      }
      if (!best) break;
      members.push(best);
      assigned.add(best.id);
    }
    const route = dropOrder(shop, members, rank);
    let spread = 0;
    for (const a of members)
      for (const b of members) if (a !== b) spread = Math.max(spread, apart(a, b));
    const wait = minutes(members);
    const waitNote = wait ? `, wait about ${String(wait)} min` : '';
    runs.push(
      members.length === 1
        ? {
            kind: 'ALONE',
            orderIds: [order.id],
            spreadMeters: 0,
            waitMinutes: wait,
            reason: `nothing else close in the same direction${waitNote}`,
          }
        : {
            kind: 'RUN',
            orderIds: route.map((o) => o.id),
            spreadMeters: spread,
            waitMinutes: wait,
            reason: `same direction, ${milesApartText(spread)}${waitNote}`,
          },
    );
  }
  return runs;
}
