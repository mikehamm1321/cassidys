import {
  dropOrder,
  metersApart,
  milesApartText,
  sameDirection,
  straightLineMeters,
  suggestRoutes,
  urgencyRank,
  type RouteOrder,
  type RoutePosition,
  type RouteSuggestSettings,
} from './route-suggest';

/**
 * Automatic delivery assignment. Pure and deterministic: the same orders, drivers and plans
 * give the same answer whatever order they arrive in.
 *
 * The shape is the one every dispatch system shares (docs/specifications/AUTO_DISPATCH.md):
 * drivers at the shop wait in a line, the one back longest takes the next run, a run holds a
 * few stops that lie the same way, and whatever a manager set by hand is left alone.
 *
 * A plan is only a proposal until its driver leaves. This function never moves an order out
 * of a plan a driver can already see unless the order or the driver is gone, so a phone does
 * not reshuffle under the driver.
 */
export interface PlanOrder extends RouteOrder {
  /** When the kitchen finished it; null while it is being made or when unknown. */
  readySince: Date | null;
}
export interface PlanDriver {
  shiftId: string;
  /** Back at the shop (or clocked in) since: the longest wait takes the next run. */
  freeSince: Date;
}
export interface CurrentPlan {
  shiftId: string;
  /** In drop order. */
  orderIds: readonly string[];
  /** Set by a manager's change: the planner neither adds to it nor reorders it. */
  locked: boolean;
}
export interface PlanSettings extends RouteSuggestSettings {
  /** Straight-line driving speed used to judge promised times. */
  averageSpeedKmh: number;
  /** Time at each door. */
  minutesPerStop: number;
}
export type WaitingReason = 'HELD' | 'NOT_READY' | 'NO_DRIVER';
export interface PlannedRun {
  shiftId: string;
  /** In drop order. */
  orderIds: string[];
  locked: boolean;
  /** Minutes until every stop is ready: 0 when all are. */
  waitMinutes: number;
  /** One short line for staff. */
  reason: string;
}
export interface DispatchPlan {
  /** In the drivers' line order. */
  runs: PlannedRun[];
  /** Most urgent first. */
  waiting: { orderId: string; reason: WaitingReason }[];
}

const MINUTE_MS = 60_000;

export function planDispatch(input: {
  shop: RoutePosition;
  now: Date;
  settings: PlanSettings;
  /** Every delivery that is ready or being made and is not out with a driver. */
  orders: readonly PlanOrder[];
  /** Orders a manager took off the automatic assignment. */
  heldOrderIds: ReadonlySet<string>;
  /** Drivers at the shop who can take a run. */
  drivers: readonly PlanDriver[];
  plans: readonly CurrentPlan[];
}): DispatchPlan {
  const { shop, now, settings, heldOrderIds } = input;
  const { maxStops, maxSpreadMeters, maxWaitMinutes, averageSpeedKmh, minutesPerStop } = settings;
  if (!(averageSpeedKmh > 0)) throw new RangeError('averageSpeedKmh must be above 0');
  if (!(minutesPerStop >= 0)) throw new RangeError('minutesPerStop cannot be negative');
  if (new Set(input.drivers.map((d) => d.shiftId)).size !== input.drivers.length)
    throw new RangeError('Driver shifts must be unique');
  if (new Set(input.plans.map((p) => p.shiftId)).size !== input.plans.length)
    throw new RangeError('A driver has one plan');

  const byId = new Map(input.orders.map((o) => [o.id, o]));
  if (byId.size !== input.orders.length) throw new RangeError('Order ids must be unique');
  const rank = urgencyRank(input.orders);
  const byUrgency = (a: string, b: string) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
  const line = [...input.drivers].sort(
    (a, b) =>
      a.freeSince.getTime() - b.freeSince.getTime() ||
      (a.shiftId < b.shiftId ? -1 : a.shiftId > b.shiftId ? 1 : 0),
  );
  const inLine = new Set(line.map((d) => d.shiftId));

  const waitMs = (o: PlanOrder) =>
    o.ready ? 0 : o.readyAt ? Math.max(0, o.readyAt.getTime() - now.getTime()) : null;
  const late = (o: PlanOrder) => !!o.promisedAt && o.promisedAt.getTime() < now.getTime();
  /** How long this ready order has already stood on the rack. */
  const stoodMs = (o: PlanOrder) =>
    o.ready && o.readySince ? Math.max(0, now.getTime() - o.readySince.getTime()) : 0;
  const driveMs = (meters: number) => (meters / 1000 / averageSpeedKmh) * 60 * MINUTE_MS;

  /**
   * The time guard: no stop may be pushed past its promised time by sharing the run. A stop
   * that would be late even going straight there alone is not the group's doing and does not
   * count.
   */
  const keepsPromises = (route: readonly PlanOrder[], leaveInMs: number) => {
    let at = shop,
      clock = now.getTime() + leaveInMs;
    for (const stop of route) {
      if (stop.position) {
        clock += driveMs(straightLineMeters(at, stop.position));
        at = stop.position;
      }
      if (stop.promisedAt && clock > stop.promisedAt.getTime()) {
        const direct =
          now.getTime() +
          (waitMs(stop) ?? 0) +
          (stop.position ? driveMs(straightLineMeters(shop, stop.position)) : 0);
        if (direct <= stop.promisedAt.getTime()) return false;
      }
      clock += minutesPerStop * MINUTE_MS;
    }
    return true;
  };
  /** Ready food never stands longer than the wait limit for a partner still being made. */
  const patient = (members: readonly PlanOrder[]) => {
    let longest = 0;
    for (const m of members) {
      const wait = waitMs(m);
      if (wait === null) return false;
      longest = Math.max(longest, wait);
    }
    if (longest === 0) return true;
    return members.every(
      (m) => !m.ready || (!late(m) && stoodMs(m) + longest <= maxWaitMinutes * MINUTE_MS),
    );
  };
  const leaveIn = (members: readonly PlanOrder[]) =>
    Math.max(0, ...members.map((m) => waitMs(m) ?? 0));
  const describe = (members: readonly PlanOrder[], locked: boolean) => {
    const wait = Math.ceil(leaveIn(members) / MINUTE_MS);
    const waitNote = wait ? `, wait about ${String(wait)} min` : '';
    if (locked) return { wait, reason: `set by a manager${waitNote}` };
    if (members.length === 1) {
      const only = members[0];
      const why =
        only && late(only)
          ? 'late, send now'
          : only && !only.position
            ? 'address not located, send alone'
            : 'nothing else close in the same direction';
      return { wait, reason: `${why}${waitNote}` };
    }
    let spread = 0;
    for (const a of members)
      for (const b of members) if (a !== b) spread = Math.max(spread, metersApart(a, b));
    return {
      wait,
      reason: `same direction, ${milesApartText(spread)}${waitNote}`,
    };
  };

  // 1. Keep what drivers already see. A plan loses an order that is gone, held or (in a plan
  //    the planner made itself) not coming out of the kitchen in time; it goes when its driver
  //    is no longer at the shop.
  const kept = new Map<string, { members: PlanOrder[]; locked: boolean; changed: boolean }>();
  const taken = new Set<string>();
  for (const plan of input.plans) {
    if (!inLine.has(plan.shiftId)) continue;
    let members: PlanOrder[] = [];
    for (const id of plan.orderIds) {
      const order = byId.get(id);
      if (order && !heldOrderIds.has(id) && !taken.has(id)) {
        members.push(order);
        taken.add(id);
      }
    }
    // Ready food that cannot wait lets go of the stops still being made; and a run with
    // nothing ready in it is given up whole: food still being made never holds a driver.
    if (!plan.locked && (!patient(members) || members.every((m) => !m.ready))) {
      for (const m of members) if (!m.ready) taken.delete(m.id);
      members = members.filter((m) => m.ready);
    }
    if (members.length) kept.set(plan.shiftId, { members, locked: plan.locked, changed: false });
  }

  const free = () =>
    input.orders
      .filter((o) => !taken.has(o.id) && !heldOrderIds.has(o.id))
      .sort((a, b) => byUrgency(a.id, b.id));
  const groupable = (o: PlanOrder) => {
    const wait = waitMs(o);
    return wait !== null && wait <= maxWaitMinutes * MINUTE_MS && !late(o) && !!o.position;
  };

  // 2. A new order joins a run that has not left yet when it lies the same way: the nearest
  //    such run, and the driver longest in line on an exact tie.
  const join = () => {
    let joined = false;
    for (const order of free()) {
      if (!groupable(order)) continue;
      let best: string | undefined,
        bestDistance = Infinity;
      for (const driver of line) {
        const plan = kept.get(driver.shiftId);
        if (!plan || plan.locked || plan.members.length >= maxStops) continue;
        let farthest = 0;
        const fits = plan.members.every((m) => {
          const d = metersApart(order, m);
          farthest = Math.max(farthest, d);
          return groupable(m) && d <= maxSpreadMeters && sameDirection(shop, order, m);
        });
        if (!fits || farthest >= bestDistance) continue;
        const together = [...plan.members, order];
        if (!patient(together)) continue;
        if (!keepsPromises(dropOrder(shop, together, rank), leaveIn(together))) continue;
        best = driver.shiftId;
        bestDistance = farthest;
      }
      const plan = best === undefined ? undefined : kept.get(best);
      if (!plan) continue;
      plan.members.push(order);
      plan.changed = true;
      taken.add(order.id);
      joined = true;
    }
    return joined;
  };
  join();

  // 3. Group what is left and hand the groups, most urgent first, down the line of drivers
  //    who have no run yet. A group that breaks a promise or keeps ready food standing loses
  //    its last drops, which are grouped again among themselves.
  const groups: PlanOrder[][] = [];
  const notReady = new Set<string>();
  let pool = free();
  while (pool.length) {
    const next: PlanOrder[] = [];
    for (const suggested of suggestRoutes({ shop, now, settings, orders: pool })) {
      let members = suggested.orderIds.flatMap((id) => byId.get(id) ?? []);
      if (suggested.kind === 'NOT_READY') {
        for (const m of members) notReady.add(m.id);
        continue;
      }
      while (
        members.length > 1 &&
        (!patient(members) || !keepsPromises(members, leaveIn(members)))
      ) {
        // The stop that is not ready goes first; otherwise the last drop.
        const drop = [...members].reverse().find((m) => !m.ready) ?? members[members.length - 1];
        if (!drop) break;
        next.push(drop);
        members = members.filter((m) => m !== drop);
      }
      if (members.every((m) => !m.ready)) {
        // Food still being made does not hold a driver by itself, whether it is one order or
        // several that would ride together; it is planned once something in it is ready.
        for (const m of members) notReady.add(m.id);
        continue;
      }
      groups.push(members);
    }
    if (next.length === pool.length) {
      for (const o of next) groups.push([o]);
      break;
    }
    pool = next.sort((a, b) => byUrgency(a.id, b.id));
  }
  groups.sort((a, b) => {
    const first = (g: PlanOrder[]) => Math.min(...g.map((m) => rank.get(m.id) ?? 0));
    // Ready food goes before food still being made.
    return leaveIn(a) - leaveIn(b) || first(a) - first(b);
  });
  const idle = line.filter((d) => !kept.has(d.shiftId));
  for (const members of groups) {
    const driver = idle.shift();
    if (!driver) break;
    kept.set(driver.shiftId, { members, locked: false, changed: true });
    for (const m of members) taken.add(m.id);
  }
  // 4. Whatever is still unassigned may ride with a run made just now. Repeated until nothing
  //    moves, so planning again from this answer changes nothing.
  while (join());
  const waiting: DispatchPlan['waiting'] = [];
  // The reason is a fact about the order, not about which group it happened to be tried in:
  // food still being made is "not ready" whether or not a driver was free (a property test
  // found the two passes of a replan naming it differently).
  for (const order of free())
    waiting.push({
      orderId: order.id,
      reason: notReady.has(order.id) || !order.ready ? 'NOT_READY' : 'NO_DRIVER',
    });
  for (const order of input.orders)
    if (heldOrderIds.has(order.id)) waiting.push({ orderId: order.id, reason: 'HELD' });
  waiting.sort((a, b) => byUrgency(a.orderId, b.orderId));

  return {
    runs: line.flatMap((driver) => {
      const plan = kept.get(driver.shiftId);
      if (!plan) return [];
      // A run the driver has already been shown keeps its order unless a stop was added.
      const route =
        plan.locked || !plan.changed ? plan.members : dropOrder(shop, plan.members, rank);
      const { wait, reason } = describe(route, plan.locked);
      return [
        {
          shiftId: driver.shiftId,
          orderIds: route.map((o) => o.id),
          locked: plan.locked,
          waitMinutes: wait,
          reason,
        },
      ];
    }),
    waiting,
  };
}
