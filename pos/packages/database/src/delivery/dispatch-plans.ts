import { createHash } from 'node:crypto';
import {
  AutoDispatchSettingsSchema,
  DispatchPlanCommandSchema,
  DispatchPlanResponseSchema,
  DispatchPlanSavedSchema,
  DriverAssignmentSchema,
  OrderSnapshotSchema,
  RouteSuggestionSettingsSchema,
  type AutoDispatchSettings,
  type DispatchOrder,
  type DispatchPlanCommand,
  type DispatchPlanResponse,
  type DispatchPlanSaved,
  type DriverAssignment,
  type DriverNeed,
  type OrderEventBody,
  type OrderSnapshot,
  type PlanDriver as PlanDriverView,
  type PlannedRun as PlannedRunView,
  type RouteSuggestionSettings,
} from '@cassidys/contracts';
import {
  applyOrderEvents,
  planDispatch,
  urgencyRank,
  type Clock,
  type IdGen,
  type PlanOrder,
  type RoutePosition,
} from '@cassidys/domain';
import { sql, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';
import { OrderStore } from '../orders/store';
import { OutboxQueue } from '../outbox/queue';
import { DispatchStore, assertReady, driverReadiness } from './dispatch';
import { orderCard } from './dispatch-queries';

/**
 * Automatic delivery assignment on the hub (docs/specifications/AUTO_DISPATCH.md).
 *
 * `plan` runs the pure planner (`planDispatch`) against the hub's current orders, drivers,
 * plans and holds and stores only the difference. `execute` carries out a person's plan
 * command. Nothing here changes an order except START, which marks food Ready when the driver
 * confirms it is in the bag and then leaves through the ordinary DEPART with all its checks.
 *
 * Lock order is the one every dispatch write keeps: the orders a write will reference (sorted
 * by id), then the location row. Stops are moved in place (position updates) wherever
 * possible so a write never takes a foreign-key lock on an order it did not lock first.
 */

const messages = {
  FORBIDDEN: 'You cannot change this planned run',
  KEY_REUSED: 'Plan command key already used with different content',
  CHANGED: 'Your run changed. Check it again.',
  OFF: 'Automatic assignment is off',
  ORDER_NOT_ELIGIBLE: 'Choose a delivery order that is being made or ready and not out yet',
  DRIVER_NOT_IN_LINE: 'Choose a driver who is at the shop and available',
  PLAN_FULL: 'A run holds at most 3 stops',
  FOOD_NOT_READY: 'An order is not marked ready. Confirm the food is in your bag.',
} as const;
export type DispatchPlanErrorKind = keyof typeof messages;
/** Every kind answers 409 except FORBIDDEN (403) and KEY_REUSED (422). */
export class DispatchPlanError extends Error {
  constructor(
    readonly kind: DispatchPlanErrorKind,
    message?: string,
  ) {
    super(message ?? messages[kind]);
  }
}

type Executor = Db | Transaction<Database>;
const MAX_ORDERS = 200;
const MINUTE_MS = 60_000;
const ELIGIBLE_STATUSES = ['IN_PRODUCTION', 'READY'];

type Resolved =
  | { status: 'OFF' }
  | { status: 'NOT_CONFIGURED' }
  | {
      status: 'OK';
      auto: AutoDispatchSettings;
      route: RouteSuggestionSettings;
      shop: RoutePosition;
    };

function resolveSettings(raw: unknown, fallbackShop: RoutePosition | undefined): Resolved {
  const settings = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const auto = AutoDispatchSettingsSchema.safeParse(settings['autoDispatch'] ?? {});
  if (auto.success && !auto.data.enabled) return { status: 'OFF' };
  const route = RouteSuggestionSettingsSchema.safeParse(settings['routeSuggestions'] ?? {});
  // An unreadable setting turns the feature off rather than guessing.
  if (!auto.success || !route.success) return { status: 'NOT_CONFIGURED' };
  const shop = route.data.shop ?? fallbackShop;
  if (!shop) return { status: 'NOT_CONFIGURED' };
  return { status: 'OK', auto: auto.data, route: route.data, shop };
}

interface Candidate {
  card: DispatchOrder;
  snapshot: OrderSnapshot;
  /** Somebody pressed Ready: what the driver and the board are shown. */
  marked: boolean;
  /** What the planner is given (an unmarked order counts as up after kitchenMinutes). */
  order: PlanOrder;
}

/**
 * Delivery orders the kitchen has and no driver has taken: most urgent first, at most 200
 * (or exactly `ids` when given, still filtered to eligible ones).
 */
async function loadCandidates(
  db: Executor,
  locationId: string,
  kitchenMinutes: number,
  now: Date,
  ids?: readonly string[],
): Promise<Candidate[]> {
  if (ids && !ids.length) return [];
  let query = db
    .selectFrom('orders')
    .innerJoin('order_revisions as r', (j) =>
      j.onRef('r.order_id', '=', 'orders.id').onRef('r.revision', '=', 'orders.revision'),
    )
    .select(['orders.id', 'orders.created_at', 'r.snapshot'])
    .where('orders.location_id', '=', locationId)
    .where('orders.fulfillment_type', '=', 'DELIVERY')
    .where('orders.fulfillment_status', 'in', ELIGIBLE_STATUSES)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('delivery_run_stops as s')
            .select('s.order_id')
            .whereRef('s.location_id', '=', 'orders.location_id')
            .whereRef('s.order_id', '=', 'orders.id')
            .where('s.active', '=', true),
        ),
      ),
    );
  if (ids) query = query.where('orders.id', 'in', [...ids]);
  const rows = await query
    .orderBy(sql`coalesce(orders.promised_at, orders.scheduled_at, orders.created_at)`)
    .orderBy(sql`orders.display_number nulls last`)
    .orderBy('orders.id')
    .limit(MAX_ORDERS)
    .execute();
  if (!rows.length) return [];
  const marks = await db
    .selectFrom('order_events')
    .select([
      'order_id',
      sql<Date | null>`min(occurred_at) filter (where type = 'OrderFired')`.as('fired'),
      sql<Date | null>`max(occurred_at) filter (where type = 'OrderReady')`.as('readied'),
    ])
    .where('location_id', '=', locationId)
    .where(
      'order_id',
      'in',
      rows.map((r) => r.id),
    )
    .where('type', 'in', ['OrderFired', 'OrderReady'])
    .groupBy('order_id')
    .execute();
  const byOrder = new Map(marks.map((m) => [m.order_id, m]));
  const kitchenMs = kitchenMinutes * MINUTE_MS;
  const out: Candidate[] = [];
  for (const row of rows) {
    const snapshot = OrderSnapshotSchema.parse(row.snapshot);
    if (snapshot.fulfillment.type !== 'DELIVERY' || !snapshot.quote.ok) continue;
    if (!ELIGIBLE_STATUSES.includes(snapshot.fulfillmentStatus)) continue;
    const card = orderCard(snapshot);
    const mark = byOrder.get(row.id);
    const fired = mark?.fired ? new Date(mark.fired) : null;
    const readied = mark?.readied ? new Date(mark.readied) : null;
    const upAt = fired ? new Date(fired.getTime() + kitchenMs) : null;
    const marked = snapshot.fulfillmentStatus === 'READY';
    const up = marked || (upAt !== null && upAt.getTime() <= now.getTime());
    out.push({
      card,
      snapshot,
      marked,
      order: {
        id: card.id,
        displayNumber: card.displayNumber,
        position: card.location?.status === 'MATCH' ? card.location.coordinates : null,
        promisedAt: card.promisedAt ? new Date(card.promisedAt) : null,
        placedAt: row.created_at,
        ready: up,
        readyAt: up ? null : upAt,
        readySince: marked ? readied : up ? upAt : null,
      },
    });
  }
  return out;
}

/**
 * The stops of a stored plan that the board and the phone show: orders still eligible and not
 * held, in drop order. A stop whose order left stays in the table until the next planner run
 * (its version does not move), so commands judge the plan by this list, never the raw one.
 */
async function shownStops(
  db: Executor,
  locationId: string,
  kitchenMinutes: number,
  now: Date,
  orderIds: readonly string[],
): Promise<Candidate[]> {
  if (!orderIds.length) return [];
  const found = new Map(
    (await loadCandidates(db, locationId, kitchenMinutes, now, orderIds)).map((c) => [
      c.card.id,
      c,
    ]),
  );
  const held = new Set(
    (
      await db
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', locationId)
        .where('order_id', 'in', [...orderIds])
        .execute()
    ).map((h) => h.order_id),
  );
  return orderIds.flatMap((id) => {
    const c = found.get(id);
    return c && !held.has(id) ? [c] : [];
  });
}

interface ShiftState {
  shiftId: string;
  employeeId: string;
  name: string;
  version: number;
  state: 'AT_SHOP' | 'OUT' | 'UNAVAILABLE';
  /** Q-82: why a driver on shift is not in line although available (empty when nothing). */
  needs: DriverNeed[];
  freeSince: Date;
}
/** Every open driver shift, with whether the driver stands in line at the shop. */
async function loadShifts(db: Executor, locationId: string): Promise<ShiftState[]> {
  const rows = await db
    .selectFrom('driver_shifts as s')
    .innerJoin('employees as e', (j) =>
      j.onRef('e.id', '=', 's.employee_id').onRef('e.location_id', '=', 's.location_id'),
    )
    .leftJoin('driver_cash_states as c', 'c.shift_id', 's.id')
    .select([
      's.id',
      's.employee_id',
      's.version',
      's.availability',
      's.opened_at',
      'e.display_name',
      'e.active',
      'e.role_id',
      'c.settled_at',
      sql<boolean>`exists(select 1 from delivery_runs r where r.location_id = s.location_id and r.employee_id = s.employee_id and r.status = 'DEPARTED')`.as(
        'out',
      ),
      sql<Date | null>`(select max(r.returned_at) from delivery_runs r where r.location_id = s.location_id and r.shift_id = s.id)`.as(
        'returned',
      ),
      sql<Date | null>`(select max(v.recorded_at) from driver_shift_events v where v.location_id = s.location_id and v.shift_id = s.id and v.event_type = 'AVAILABILITY' and v.snapshot->>'availability' = 'AVAILABLE')`.as(
        'available',
      ),
      // Q-82: the same facts DEPART checks (driverReadiness), for every shift at once.
      sql<boolean>`exists(select 1 from time_entries t where t.location_id = s.location_id and t.employee_id = s.employee_id and t.clock_out_at is null)`.as(
        'clocked_in',
      ),
      sql<boolean>`exists(select 1 from driver_cash_movements m where m.location_id = s.location_id and m.shift_id = s.id and m.payload->>'type' = 'BANK_ISSUED')`.as(
        'banked',
      ),
      // Joining the line once ready: a driver given the bank late does not jump the line.
      sql<Date | null>`(select max(t.clock_in_at) from time_entries t where t.location_id = s.location_id and t.employee_id = s.employee_id and t.clock_out_at is null)`.as(
        'clocked_at',
      ),
      sql<Date | null>`(select min(m.recorded_at) from driver_cash_movements m where m.location_id = s.location_id and m.shift_id = s.id and m.payload->>'type' = 'BANK_ISSUED')`.as(
        'banked_at',
      ),
    ])
    .where('s.location_id', '=', locationId)
    .where('s.status', '=', 'OPEN')
    .orderBy('s.opened_at')
    .orderBy('s.id')
    .limit(100)
    .execute();
  return rows.map((row) => {
    const times = [row.opened_at, row.returned, row.available, row.clocked_at, row.banked_at]
      .filter((t): t is Date => t !== null)
      .map((t) => new Date(t).getTime());
    // Only a driver who could otherwise stand in line is told what is missing.
    const could =
      !row.out &&
      row.availability === 'AVAILABLE' &&
      row.active &&
      row.role_id === 'DRIVER' &&
      !row.settled_at;
    const needs: DriverNeed[] = could
      ? [
          ...(row.clocked_in ? [] : ['CLOCK_IN' as const]),
          ...(row.banked ? [] : ['CASH_BANK' as const]),
        ]
      : [];
    return {
      shiftId: row.id,
      employeeId: row.employee_id,
      name: row.display_name,
      version: row.version,
      // A driver who cannot leave is not in line: no run is planned for them (Q-82).
      state: row.out ? 'OUT' : could && !needs.length ? 'AT_SHOP' : 'UNAVAILABLE',
      needs,
      freeSince: new Date(Math.max(...times)),
    };
  });
}
/** Drivers at the shop, the one back longest first (the planner's own order). */
function lineOf(shifts: readonly ShiftState[]): ShiftState[] {
  return shifts
    .filter((s) => s.state === 'AT_SHOP')
    .sort(
      (a, b) =>
        a.freeSince.getTime() - b.freeSince.getTime() ||
        (a.shiftId < b.shiftId ? -1 : a.shiftId > b.shiftId ? 1 : 0),
    );
}

interface StoredPlan {
  shiftId: string;
  employeeId: string;
  version: number;
  locked: boolean;
  reason: string;
  /** In drop order. */
  orderIds: string[];
}
async function loadPlans(
  db: Executor,
  locationId: string,
  shiftId?: string,
): Promise<Map<string, StoredPlan>> {
  let plans = db.selectFrom('delivery_plans').selectAll().where('location_id', '=', locationId);
  let stops = db
    .selectFrom('delivery_plan_stops')
    .selectAll()
    .where('location_id', '=', locationId);
  if (shiftId) {
    plans = plans.where('shift_id', '=', shiftId);
    stops = stops.where('shift_id', '=', shiftId);
  }
  const out = new Map<string, StoredPlan>();
  for (const row of await plans.execute())
    out.set(row.shift_id, {
      shiftId: row.shift_id,
      employeeId: row.employee_id,
      version: row.version,
      locked: row.locked,
      reason: row.reason,
      orderIds: [],
    });
  for (const stop of await stops.orderBy('shift_id').orderBy('position').execute())
    out.get(stop.shift_id)?.orderIds.push(stop.order_id);
  return out;
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);
/** The planner's wait note goes stale by the minute; the wait is shown live instead. */
const plainReason = (reason: string) => reason.replace(/, wait about \d+ min$/, '').slice(0, 200);
const MANAGER_REASON = 'set by a manager';

/** Take orders off a plan (first step of any move, so an order is never on two plans). */
async function removeStops(
  trx: Transaction<Database>,
  locationId: string,
  shiftId: string,
  orderIds: readonly string[],
) {
  if (!orderIds.length) return;
  await trx
    .deleteFrom('delivery_plan_stops')
    .where('location_id', '=', locationId)
    .where('shift_id', '=', shiftId)
    .where('order_id', 'in', [...orderIds])
    .execute();
}
/**
 * Write a plan's header and its stops in drop order. Kept stops are renumbered in place (the
 * position constraint is deferred); only stops new to this plan are inserted. Call
 * `removeStops` for orders leaving any plan first.
 */
async function savePlan(
  trx: Transaction<Database>,
  locationId: string,
  now: Date,
  existing: StoredPlan | undefined,
  next: {
    shiftId: string;
    employeeId: string;
    orderIds: readonly string[];
    locked: boolean;
    reason: string;
    waitMinutes: number;
  },
): Promise<number> {
  const empty = next.orderIds.length === 0;
  const values = {
    // A lock on a plan with nothing on it is cleared.
    locked: empty ? false : next.locked,
    reason: empty ? '' : plainReason(next.reason),
    wait_minutes: empty ? 0 : next.waitMinutes,
    updated_at: now,
  };
  let version: number;
  if (existing) {
    version = existing.version + 1;
    await trx
      .updateTable('delivery_plans')
      .set({ ...values, version })
      .where('location_id', '=', locationId)
      .where('shift_id', '=', next.shiftId)
      .execute();
  } else {
    version = 1;
    await trx
      .insertInto('delivery_plans')
      .values({
        ...values,
        version,
        location_id: locationId,
        shift_id: next.shiftId,
        employee_id: next.employeeId,
      })
      .execute();
  }
  const before = new Set(existing?.orderIds ?? []);
  const stale = [...before].filter((id) => !next.orderIds.includes(id));
  await removeStops(trx, locationId, next.shiftId, stale);
  const added: { order_id: string; position: number }[] = [];
  for (const [i, orderId] of next.orderIds.entries()) {
    if (!before.has(orderId)) {
      added.push({ order_id: orderId, position: i + 1 });
      continue;
    }
    await trx
      .updateTable('delivery_plan_stops')
      .set({ position: i + 1 })
      .where('location_id', '=', locationId)
      .where('shift_id', '=', next.shiftId)
      .where('order_id', '=', orderId)
      .execute();
  }
  if (added.length)
    await trx
      .insertInto('delivery_plan_stops')
      .values(added.map((a) => ({ ...a, location_id: locationId, shift_id: next.shiftId })))
      .execute();
  return version;
}

async function publish(
  trx: Transaction<Database>,
  ids: IdGen,
  locationId: string,
  now: Date,
  payload: Record<string, unknown>,
) {
  await OutboxQueue.enqueue(trx, {
    id: ids.next(),
    locationId,
    topic: `dispatch.${locationId}`,
    eventType: 'dispatch.changed',
    payload,
    availableAt: now,
  });
}

/**
 * Backlog 19: an order marked out for delivery (or delivered) by hand from the open-orders
 * board, outside any run, leaves its planned run in the same transaction as the order's own
 * change, so no phone or board is shown food that already left with somebody.
 * Its hold goes too, as in a planner run. The plan's version moves (a driver holding the old
 * one is told the run changed), the change is recorded and the board and phones are told.
 *
 * The caller holds the order's row lock; the location is locked next, the order every
 * dispatch write keeps. No other order is locked or referenced: the stops left behind keep
 * their positions (the next planner run renumbers them). Answers whether anything changed.
 */
export async function releaseFromPlans(
  trx: Transaction<Database>,
  ids: IdGen,
  locationId: string,
  orderId: string,
  now: Date,
): Promise<boolean> {
  const stop = await trx
    .selectFrom('delivery_plan_stops')
    .select('shift_id')
    .where('location_id', '=', locationId)
    .where('order_id', '=', orderId)
    .executeTakeFirst();
  const hold = await trx
    .selectFrom('delivery_plan_holds')
    .select('order_id')
    .where('location_id', '=', locationId)
    .where('order_id', '=', orderId)
    .executeTakeFirst();
  if (!stop && !hold) return false;
  await lockLocation(trx, locationId);
  const released = (
    await trx
      .deleteFrom('delivery_plan_holds')
      .where('location_id', '=', locationId)
      .where('order_id', '=', orderId)
      .returning('order_id')
      .execute()
  ).map((h) => h.order_id);
  const changes: { shiftId: string; before: string[]; after: string[]; version: number }[] = [];
  // Read again under the location lock: a planner run may have moved it meanwhile.
  const still = await trx
    .selectFrom('delivery_plan_stops')
    .select('shift_id')
    .where('location_id', '=', locationId)
    .where('order_id', '=', orderId)
    .executeTakeFirst();
  const plan = still && (await loadPlans(trx, locationId, still.shift_id)).get(still.shift_id);
  if (plan) {
    const after = plan.orderIds.filter((id) => id !== orderId);
    await removeStops(trx, locationId, plan.shiftId, [orderId]);
    const version = plan.version + 1;
    await trx
      .updateTable('delivery_plans')
      .set({
        version,
        updated_at: now,
        // A plan left with nothing on it loses its lock and its note, as in `savePlan`.
        ...(after.length ? {} : { locked: false, reason: '', wait_minutes: 0 }),
      })
      .where('location_id', '=', locationId)
      .where('shift_id', '=', plan.shiftId)
      .execute();
    changes.push({ shiftId: plan.shiftId, before: plan.orderIds, after, version });
  }
  if (!changes.length && !released.length) return false;
  await trx
    .insertInto('delivery_plan_events')
    .values({
      id: ids.next(),
      location_id: locationId,
      event_type: 'PLANNED',
      shift_id: null,
      order_id: orderId,
      command_key: null,
      command_hash: null,
      device_id: null,
      employee_id: null,
      detail: JSON.stringify({ changes, releasedHolds: released, orderLeft: orderId }),
      recorded_at: now,
    })
    .execute();
  await publish(trx, ids, locationId, now, { planned: true });
  return true;
}

async function lockOrders(
  trx: Transaction<Database>,
  locationId: string,
  orderIds: readonly string[],
  mode: 'update' | 'keyShare',
) {
  if (!orderIds.length) return;
  const query = trx
    .selectFrom('orders')
    .select('id')
    .where('location_id', '=', locationId)
    .where('id', 'in', [...orderIds])
    .orderBy('id');
  await (mode === 'update' ? query.forUpdate() : query.forKeyShare()).execute();
}
/** Whether switching off has anything to clear: a plan with stops or a lock, or a hold. */
async function hasPlansOrHolds(trx: Transaction<Database>, locationId: string) {
  const row = await sql<{ any: boolean }>`
    SELECT EXISTS (
        SELECT 1 FROM delivery_plans
        WHERE location_id = ${locationId} AND locked)
      OR EXISTS (SELECT 1 FROM delivery_plan_stops WHERE location_id = ${locationId})
      OR EXISTS (SELECT 1 FROM delivery_plan_holds WHERE location_id = ${locationId}) AS any`.execute(
    trx,
  );
  return row.rows[0]?.any === true;
}
async function lockLocation(trx: Transaction<Database>, locationId: string) {
  const row = await trx
    .selectFrom('locations')
    .select('settings')
    .where('id', '=', locationId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return row.settings;
}

export interface AutoDispatchOptions {
  /** Where the shop is when the settings do not say (the API reads the delivery circle). */
  shopFallback?: () => Promise<RoutePosition | undefined>;
}
export interface PlanOutcome {
  status: 'OFF' | 'NOT_CONFIGURED' | 'OK';
  /** Something was written (and published). */
  changed: boolean;
}
interface CommandContext {
  actor: { deviceId: string; employeeId: string };
  key: string;
  /** DELIVERY_RUN_MANAGE. */
  canManage: boolean;
}

export class DispatchPlanStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
    private readonly options: AutoDispatchOptions = {},
  ) {}

  /** The fallback shop position, looked up only when the settings have none. */
  private async fallbackShop(locationId: string): Promise<RoutePosition | undefined> {
    if (!this.options.shopFallback) return undefined;
    const row = await this.db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', locationId)
      .executeTakeFirst();
    const route = RouteSuggestionSettingsSchema.safeParse(row?.settings['routeSuggestions'] ?? {});
    if (route.success && route.data.shop) return undefined;
    return this.options.shopFallback();
  }

  /** Run the planner once and store what changed. */
  async plan(locationId: string): Promise<PlanOutcome> {
    const fallback = await this.fallbackShop(locationId);
    return this.db.transaction().execute(async (trx) => {
      const now = this.clock.now();
      // Orders that may gain a stop are locked before the location, like every dispatch write.
      const first = resolveSettings(
        (
          await trx
            .selectFrom('locations')
            .select('settings')
            .where('id', '=', locationId)
            .executeTakeFirstOrThrow()
        ).settings,
        fallback,
      );
      // Off (or no shop position) with nothing left to clear: the locked path below would
      // write nothing either, so skip the shop lock. This runs on every nudge, and the lock
      // would make every other dispatch write wait for nothing. This run then simply counts as
      // one that finished before a switch-on or a new plan committed after these reads; the
      // next run (the API's timer, or the next nudge) plans it, as it would have anyway.
      if (first.status !== 'OK' && !(await hasPlansOrHolds(trx, locationId)))
        return { status: first.status, changed: false };
      const preview =
        first.status === 'OK'
          ? await loadCandidates(trx, locationId, first.auto.kitchenMinutes, now)
          : [];
      const lockedIds = new Set(preview.map((c) => c.card.id));
      await lockOrders(trx, locationId, [...lockedIds].sort(), 'keyShare');
      const resolved = resolveSettings(await lockLocation(trx, locationId), fallback);
      if (resolved.status !== 'OK')
        return { status: resolved.status, changed: await this.clearAll(trx, locationId, now) };
      return {
        status: 'OK' as const,
        changed: await this.planLocked(trx, locationId, resolved, lockedIds, now),
      };
    });
  }

  /**
   * Switched off (or the shop's position is gone): every plan loses its stops and its lock and
   * every hold goes, so nothing stale comes back when it is switched on again. Nothing to
   * clear: nothing written. Only deletes and header updates, so no order lock is needed.
   */
  private async clearAll(
    trx: Transaction<Database>,
    locationId: string,
    now: Date,
  ): Promise<boolean> {
    const plans = [...(await loadPlans(trx, locationId)).values()].filter(
      (p) => p.orderIds.length || p.locked,
    );
    const released = (
      await trx
        .deleteFrom('delivery_plan_holds')
        .where('location_id', '=', locationId)
        .returning('order_id')
        .execute()
    ).map((h) => h.order_id);
    if (!plans.length && !released.length) return false;
    const changes: { shiftId: string; before: string[]; after: string[]; version: number }[] = [];
    for (const plan of plans) {
      await removeStops(trx, locationId, plan.shiftId, plan.orderIds);
      const version = await savePlan(
        trx,
        locationId,
        now,
        { ...plan, orderIds: [] },
        { ...plan, orderIds: [], locked: false, waitMinutes: 0 },
      );
      changes.push({ shiftId: plan.shiftId, before: plan.orderIds, after: [], version });
    }
    await trx
      .insertInto('delivery_plan_events')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        event_type: 'PLANNED',
        shift_id: null,
        order_id: null,
        command_key: null,
        command_hash: null,
        device_id: null,
        employee_id: null,
        detail: JSON.stringify({ changes, releasedHolds: released, cleared: true }),
        recorded_at: now,
      })
      .execute();
    await publish(trx, this.ids, locationId, now, { planned: true });
    return true;
  }

  private async planLocked(
    trx: Transaction<Database>,
    locationId: string,
    resolved: Extract<Resolved, { status: 'OK' }>,
    lockedIds: ReadonlySet<string>,
    now: Date,
  ): Promise<boolean> {
    const candidates = (
      await loadCandidates(trx, locationId, resolved.auto.kitchenMinutes, now)
    ).filter((c) => lockedIds.has(c.card.id));
    const shifts = await loadShifts(trx, locationId);
    const byShift = new Map(shifts.map((s) => [s.shiftId, s]));
    const line = lineOf(shifts);
    const plans = await loadPlans(trx, locationId);
    // An order that left (delivered, cancelled, now pickup, out with a driver) loses its hold,
    // so it cannot come back held later.
    const released = (
      await sql<{ order_id: string }>`
        DELETE FROM delivery_plan_holds h
        WHERE h.location_id = ${locationId}
          AND NOT EXISTS (
            SELECT 1 FROM orders o
            WHERE o.location_id = h.location_id AND o.id = h.order_id
              AND o.fulfillment_type = 'DELIVERY'
              AND o.fulfillment_status IN ('IN_PRODUCTION', 'READY')
              AND NOT EXISTS (
                SELECT 1 FROM delivery_run_stops s
                WHERE s.location_id = o.location_id AND s.order_id = o.id AND s.active))
        RETURNING h.order_id`.execute(trx)
    ).rows.map((r) => r.order_id);
    const held = new Set(
      (
        await trx
          .selectFrom('delivery_plan_holds')
          .select('order_id')
          .where('location_id', '=', locationId)
          .execute()
      ).map((h) => h.order_id),
    );
    const result = planDispatch({
      shop: resolved.shop,
      now,
      settings: { ...resolved.route, ...resolved.auto },
      orders: candidates.map((c) => c.order),
      heldOrderIds: held,
      drivers: line.map((d) => ({ shiftId: d.shiftId, freeSince: d.freeSince })),
      plans: [...plans.values()]
        .filter((p) => p.orderIds.length)
        .map((p) => ({ shiftId: p.shiftId, orderIds: p.orderIds, locked: p.locked })),
    });
    const after = new Map(result.runs.map((r) => [r.shiftId, r]));
    const changes: {
      shiftId: string;
      before: string[];
      after: string[];
      run: (typeof result.runs)[number] | undefined;
    }[] = [];
    for (const shiftId of new Set([...plans.keys(), ...after.keys()])) {
      const old = plans.get(shiftId);
      const next = after.get(shiftId);
      const before = old?.orderIds ?? [];
      const nextIds = next?.orderIds ?? [];
      const wasLocked = old?.locked ?? false;
      const isLocked = nextIds.length ? (next?.locked ?? false) : false;
      if (sameList(before, nextIds) && wasLocked === isLocked) continue;
      changes.push({ shiftId, before, after: nextIds, run: next });
    }
    if (!changes.length && !released.length) return false;
    // Every departure first, so an order moving between drivers is never on two plans.
    for (const change of changes)
      await removeStops(
        trx,
        locationId,
        change.shiftId,
        change.before.filter((id) => !change.after.includes(id)),
      );
    const versions: Record<string, number> = {};
    for (const change of changes) {
      const old = plans.get(change.shiftId);
      const employeeId = old?.employeeId ?? byShift.get(change.shiftId)?.employeeId;
      if (!employeeId) throw new Error('Planned shift is missing');
      versions[change.shiftId] = await savePlan(
        trx,
        locationId,
        now,
        old && { ...old, orderIds: old.orderIds.filter((id) => change.after.includes(id)) },
        {
          shiftId: change.shiftId,
          employeeId,
          orderIds: change.after,
          locked: change.run?.locked ?? false,
          reason: change.run?.reason ?? '',
          waitMinutes: change.run?.waitMinutes ?? 0,
        },
      );
    }
    await trx
      .insertInto('delivery_plan_events')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        event_type: 'PLANNED',
        shift_id: null,
        order_id: null,
        command_key: null,
        command_hash: null,
        device_id: null,
        employee_id: null,
        detail: JSON.stringify({
          changes: changes.map((c) => ({
            shiftId: c.shiftId,
            before: c.before,
            after: c.after,
            version: versions[c.shiftId],
          })),
          releasedHolds: released,
        }),
        recorded_at: now,
      })
      .execute();
    await publish(trx, this.ids, locationId, now, { planned: true });
    return true;
  }

  /** What the board and the phones are shown, from one consistent snapshot. */
  private async view(locationId: string) {
    const fallback = await this.fallbackShop(locationId);
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const now = this.clock.now();
        const row = await trx
          .selectFrom('locations')
          .select('settings')
          .where('id', '=', locationId)
          .executeTakeFirst();
        const resolved = resolveSettings(row?.settings, fallback);
        if (resolved.status !== 'OK') return { status: resolved.status };
        const candidates = await loadCandidates(trx, locationId, resolved.auto.kitchenMinutes, now);
        const byId = new Map(candidates.map((c) => [c.card.id, c]));
        const shifts = await loadShifts(trx, locationId);
        const line = lineOf(shifts);
        const plans = await loadPlans(trx, locationId);
        const held = new Set(
          (
            await trx
              .selectFrom('delivery_plan_holds')
              .select('order_id')
              .where('location_id', '=', locationId)
              .execute()
          ).map((h) => h.order_id),
        );
        const planned = new Set<string>();
        // A plan whose driver left the line, or a stop whose order left, is not shown: the
        // next planner run removes it.
        const runs: PlannedRunView[] = line.flatMap((driver) => {
          const plan = plans.get(driver.shiftId);
          const stops = (plan?.orderIds ?? [])
            .map((id) => byId.get(id))
            .filter((c): c is Candidate => c !== undefined && !held.has(c.card.id));
          if (!plan || !stops.length) return [];
          for (const s of stops) planned.add(s.card.id);
          const waitMs = Math.max(
            0,
            ...stops.map((s) =>
              s.order.ready || !s.order.readyAt ? 0 : s.order.readyAt.getTime() - now.getTime(),
            ),
          );
          return [
            {
              shiftId: driver.shiftId,
              employeeId: driver.employeeId,
              driverName: driver.name,
              version: plan.version,
              locked: plan.locked,
              waitMinutes: Math.ceil(waitMs / MINUTE_MS),
              reason: plan.reason || (plan.locked ? MANAGER_REASON : 'planned'),
              stops: stops.map((s) => ({ order: s.card, ready: s.marked })),
            },
          ];
        });
        const rank = urgencyRank(candidates.map((c) => c.order));
        const waiting = candidates
          .filter((c) => !planned.has(c.card.id))
          .sort((a, b) => (rank.get(a.card.id) ?? 0) - (rank.get(b.card.id) ?? 0))
          .map((c) => ({
            order: c.card,
            ready: c.marked,
            reason: held.has(c.card.id)
              ? ('HELD' as const)
              : c.order.ready
                ? ('NO_DRIVER' as const)
                : ('NOT_READY' as const),
          }));
        const lineNumber = new Map(line.map((d, i) => [d.shiftId, i + 1]));
        const stateRank = { AT_SHOP: 0, OUT: 1, UNAVAILABLE: 2 } as const;
        const drivers: PlanDriverView[] = [...shifts]
          .sort(
            (a, b) =>
              stateRank[a.state] - stateRank[b.state] ||
              (lineNumber.get(a.shiftId) ?? 0) - (lineNumber.get(b.shiftId) ?? 0) ||
              a.name.localeCompare(b.name) ||
              (a.shiftId < b.shiftId ? -1 : 1),
          )
          .map((s) => ({
            shiftId: s.shiftId,
            employeeId: s.employeeId,
            name: s.name,
            state: s.state,
            lineNumber: lineNumber.get(s.shiftId) ?? null,
            ...(s.needs.length ? { needs: s.needs } : {}),
          }));
        return {
          status: 'OK' as const,
          asOf: now.toISOString(),
          runs,
          waiting,
          drivers,
          line,
          shifts,
        };
      });
  }

  /** GET /v1/dispatch/plan. */
  async board(locationId: string): Promise<DispatchPlanResponse> {
    const view = await this.view(locationId);
    if (view.status !== 'OK') return { status: view.status };
    return DispatchPlanResponseSchema.parse({
      status: 'OK',
      asOf: view.asOf,
      runs: view.runs.slice(0, 100),
      waiting: view.waiting.slice(0, 100),
      drivers: view.drivers.slice(0, 100),
    });
  }

  /**
   * The signed-in driver's own planned run, or their place in line. Never another driver's
   * plan. The caller adds `active` and asks only while the driver has no run on the road.
   */
  async assignment(
    locationId: string,
    employeeId: string,
  ): Promise<Pick<DriverAssignment, 'next' | 'line' | 'needs'>> {
    const view = await this.view(locationId);
    if (view.status !== 'OK') return { next: null, line: null };
    const index = view.line.findIndex((d) => d.employeeId === employeeId);
    const me = view.line[index];
    if (!me) {
      // Q-82: on shift but not in line for want of a clock-in or a bank: the phone says which.
      const needs = view.shifts.find((s) => s.employeeId === employeeId)?.needs ?? [];
      return { next: null, line: null, ...(needs.length ? { needs } : {}) };
    }
    const run = view.runs.find((r) => r.shiftId === me.shiftId);
    const answer = run
      ? { active: null, next: run, line: null }
      : { active: null, next: null, line: { number: index + 1, of: view.line.length } };
    const { next, line } = DriverAssignmentSchema.parse(answer);
    return { next, line };
  }

  /** POST /v1/dispatch/plan-commands. Replays by key with the same answer. */
  async execute(
    locationId: string,
    raw: DispatchPlanCommand,
    context: CommandContext,
  ): Promise<DispatchPlanSaved> {
    const command = DispatchPlanCommandSchema.parse(raw);
    if (command.type !== 'START' && !context.canManage) throw new DispatchPlanError('FORBIDDEN');
    const hash = createHash('sha256')
      .update(JSON.stringify({ command, actor: context.actor }))
      .digest('hex');
    if (command.type === 'START') return this.start(locationId, command, context, hash);
    const fallback = await this.fallbackShop(locationId);
    const orderIds = command.type === 'ASSIGN' || command.type === 'HOLD' ? [command.orderId] : [];
    const answer = await this.db.transaction().execute(async (trx) => {
      await lockOrders(trx, locationId, orderIds, 'keyShare');
      const resolved = resolveSettings(await lockLocation(trx, locationId), fallback);
      const prior = await this.prior(trx, locationId, context.key, hash);
      if (prior) return prior;
      if (resolved.status !== 'OK') throw new DispatchPlanError('OFF');
      const now = this.clock.now();
      const eligible = async (id: string) => {
        const [found] = await loadCandidates(trx, locationId, resolved.auto.kitchenMinutes, now, [
          id,
        ]);
        if (!found) throw new DispatchPlanError('ORDER_NOT_ELIGIBLE');
        return found;
      };
      /** Take an order off whatever plan holds it (that plan keeps its lock). */
      const takeOff = async (orderId: string, unless?: string) => {
        const stop = await trx
          .selectFrom('delivery_plan_stops')
          .select('shift_id')
          .where('location_id', '=', locationId)
          .where('order_id', '=', orderId)
          .executeTakeFirst();
        if (!stop || stop.shift_id === unless) return undefined;
        const plan = (await loadPlans(trx, locationId, stop.shift_id)).get(stop.shift_id);
        if (!plan) return undefined;
        await removeStops(trx, locationId, plan.shiftId, [orderId]);
        const rest = plan.orderIds.filter((id) => id !== orderId);
        await savePlan(
          trx,
          locationId,
          now,
          { ...plan, orderIds: rest },
          { ...plan, orderIds: rest, waitMinutes: 0 },
        );
        return plan.shiftId;
      };
      /** The plan at the version the manager saw, with the stops the board showed. */
      const planOf = async (shiftId: string, expectedVersion: number) => {
        const plan = (await loadPlans(trx, locationId, shiftId)).get(shiftId);
        const shown = plan
          ? await shownStops(trx, locationId, resolved.auto.kitchenMinutes, now, plan.orderIds)
          : [];
        if (!plan || !shown.length || plan.version !== expectedVersion)
          throw new DispatchPlanError('CHANGED', 'The planned run changed; reload and try again');
        return { plan, shown };
      };
      let detail: Record<string, unknown>;
      let shiftId: string | null = null,
        orderId: string | null = null;
      switch (command.type) {
        case 'ASSIGN': {
          ({ orderId, shiftId } = command);
          await eligible(command.orderId);
          const all = await loadShifts(trx, locationId);
          const driver = lineOf(all).find((d) => d.shiftId === command.shiftId);
          if (!driver) {
            // Q-82: name what is missing, not just "not in line".
            const shift = all.find((d) => d.shiftId === command.shiftId);
            if (shift?.needs.length) assertReady({ needs: shift.needs }, shift.name);
            throw new DispatchPlanError('DRIVER_NOT_IN_LINE');
          }
          const target = (await loadPlans(trx, locationId, command.shiftId)).get(command.shiftId);
          // Stops whose order already left do not count against the three.
          const still = new Set(
            (
              await loadCandidates(
                trx,
                locationId,
                resolved.auto.kitchenMinutes,
                now,
                target?.orderIds ?? [],
              )
            ).map((c) => c.card.id),
          );
          const ids = (target?.orderIds ?? []).filter(
            (id) => id !== command.orderId && still.has(id),
          );
          if (ids.length >= 3) throw new DispatchPlanError('PLAN_FULL');
          const from = await takeOff(command.orderId, command.shiftId);
          await trx
            .deleteFrom('delivery_plan_holds')
            .where('location_id', '=', locationId)
            .where('order_id', '=', command.orderId)
            .execute();
          const at = Math.min(command.position ?? ids.length + 1, ids.length + 1);
          ids.splice(at - 1, 0, command.orderId);
          let version = target?.version;
          if (!target || !target.locked || !sameList(target.orderIds, ids)) {
            await removeStops(
              trx,
              locationId,
              command.shiftId,
              (target?.orderIds ?? []).filter((id) => !ids.includes(id)),
            );
            version = await savePlan(
              trx,
              locationId,
              now,
              target && { ...target, orderIds: target.orderIds.filter((id) => ids.includes(id)) },
              {
                shiftId: command.shiftId,
                employeeId: driver.employeeId,
                orderIds: ids,
                locked: true,
                reason: MANAGER_REASON,
                waitMinutes: 0,
              },
            );
          }
          detail = { orderId, shiftId, fromShiftId: from ?? null, position: at, version };
          break;
        }
        case 'HOLD': {
          orderId = command.orderId;
          await eligible(command.orderId);
          const from = await takeOff(command.orderId);
          await trx
            .insertInto('delivery_plan_holds')
            .values({
              location_id: locationId,
              order_id: command.orderId,
              held_by: context.actor.employeeId,
              held_at: now,
            })
            .onConflict((oc) => oc.columns(['location_id', 'order_id']).doNothing())
            .execute();
          detail = { orderId, fromShiftId: from ?? null };
          break;
        }
        case 'RELEASE': {
          orderId = command.orderId;
          const gone = await trx
            .deleteFrom('delivery_plan_holds')
            .where('location_id', '=', locationId)
            .where('order_id', '=', command.orderId)
            .returning('order_id')
            .execute();
          detail = { orderId, released: gone.length > 0 };
          break;
        }
        case 'REORDER': {
          shiftId = command.shiftId;
          const { plan, shown } = await planOf(command.shiftId, command.expectedVersion);
          // Compared with what the board showed: a stop whose order left (and is hidden) does
          // not block the manager; saving drops it.
          const shownIds = shown.map((c) => c.card.id);
          if (
            shownIds.length !== command.orderIds.length ||
            !command.orderIds.every((id) => shownIds.includes(id))
          )
            throw new DispatchPlanError('CHANGED', 'The planned run changed; reload and try again');
          let version = plan.version;
          if (!plan.locked || !sameList(plan.orderIds, command.orderIds))
            version = await savePlan(trx, locationId, now, plan, {
              ...plan,
              orderIds: command.orderIds,
              locked: true,
              reason: MANAGER_REASON,
              waitMinutes: 0,
            });
          detail = { shiftId, orderIds: command.orderIds, version };
          break;
        }
        case 'LOCK':
        case 'UNLOCK': {
          shiftId = command.shiftId;
          const { plan } = await planOf(command.shiftId, command.expectedVersion);
          const locked = command.type === 'LOCK';
          let version = plan.version;
          if (plan.locked !== locked)
            version = await savePlan(trx, locationId, now, plan, {
              ...plan,
              locked,
              reason: locked ? MANAGER_REASON : 'given back to automatic assignment',
              waitMinutes: 0,
            });
          detail = { shiftId, version };
          break;
        }
        case 'REPLAN':
          detail = {};
          break;
      }
      const saved: DispatchPlanSaved = { ok: true };
      await this.record(trx, locationId, now, {
        type: command.type,
        shiftId,
        orderId,
        context,
        hash,
        detail: { ...detail, answer: saved },
      });
      return saved;
    });
    if (command.type === 'REPLAN') await this.plan(locationId);
    return answer;
  }

  private async prior(
    trx: Executor,
    locationId: string,
    key: string,
    hash: string,
  ): Promise<DispatchPlanSaved | undefined> {
    const prior = await trx
      .selectFrom('delivery_plan_events')
      .select(['command_hash', 'detail'])
      .where('location_id', '=', locationId)
      .where('command_key', '=', key)
      .executeTakeFirst();
    if (!prior) return undefined;
    if (prior.command_hash !== hash) throw new DispatchPlanError('KEY_REUSED');
    return DispatchPlanSavedSchema.parse((prior.detail as { answer?: unknown }).answer);
  }

  private async record(
    trx: Transaction<Database>,
    locationId: string,
    now: Date,
    input: {
      type: DispatchPlanCommand['type'];
      shiftId: string | null;
      orderId: string | null;
      context: CommandContext;
      hash: string;
      /** Ids, positions and versions only. */
      detail: Record<string, unknown>;
    },
  ) {
    await trx
      .insertInto('delivery_plan_events')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        event_type: input.type,
        shift_id: input.shiftId,
        order_id: input.orderId,
        command_key: input.context.key,
        command_hash: input.hash,
        device_id: input.context.actor.deviceId,
        employee_id: input.context.actor.employeeId,
        detail: JSON.stringify(input.detail),
        recorded_at: now,
      })
      .execute();
    await publish(trx, this.ids, locationId, now, { plan: input.type });
  }

  /**
   * Leave with a planned run. Three transactions on purpose: (1) check the plan and mark the
   * confirmed food Ready, (2) the ordinary DEPART, (3) clear the plan and record the answer.
   * An order marked ready whose departure then fails is still right (the food was confirmed
   * in hand). The DEPART key is derived from this command's key, so a retry after any crash
   * finds the departure instead of leaving twice.
   */
  private async start(
    locationId: string,
    command: Extract<DispatchPlanCommand, { type: 'START' }>,
    context: CommandContext,
    hash: string,
  ): Promise<DispatchPlanSaved> {
    const departKey = `plan-start:${createHash('sha256').update(context.key).digest('hex')}`;
    const fallback = await this.fallbackShop(locationId);
    const changed = () => new DispatchPlanError('CHANGED');
    const readShift = (db: Executor) =>
      db
        .selectFrom('driver_shifts')
        .select(['employee_id', 'version'])
        .where('location_id', '=', locationId)
        .where('id', '=', command.shiftId)
        .executeTakeFirst();
    // 403 only for another driver's shift, checked before any lock is taken: the driver's
    // phone signs out on a 403. Anything else that went missing is "your run changed". A
    // shift never changes hands, so this answer cannot go stale.
    const owner = await readShift(this.db);
    if (!context.canManage && owner && owner.employee_id !== context.actor.employeeId)
      throw new DispatchPlanError('FORBIDDEN');
    const pre = (await loadPlans(this.db, locationId, command.shiftId)).get(command.shiftId);
    const preIds = [...(pre?.orderIds ?? [])].sort();
    // A manager's ASSIGN or HOLD that lands between this first transaction and the departure
    // loses to the departure (the driver already has the food); the replan after the command
    // clears any stop left behind.
    const step = await this.db.transaction().execute(async (trx) => {
      await lockOrders(trx, locationId, preIds, 'update');
      const resolved = resolveSettings(await lockLocation(trx, locationId), fallback);
      const shift = await readShift(trx);
      const prior = await this.prior(trx, locationId, context.key, hash);
      if (prior) return { kind: 'done' as const, answer: prior };
      const departed = await trx
        .selectFrom('delivery_events')
        .select(['run_id', 'version'])
        .where('location_id', '=', locationId)
        .where('command_key', '=', departKey)
        .executeTakeFirst();
      if (departed)
        return { kind: 'departed' as const, runId: departed.run_id, version: departed.version };
      if (resolved.status !== 'OK') throw new DispatchPlanError('OFF');
      if (!shift) throw changed();
      // Q-82, before any food is marked Ready: say what is missing rather than "your run
      // changed" (the plan went when the driver left the line). DEPART checks again under
      // its locks; this one only gives the driver the real reason early.
      const name = await trx
        .selectFrom('employees')
        .select('display_name')
        .where('location_id', '=', locationId)
        .where('id', '=', shift.employee_id)
        .executeTakeFirst();
      assertReady(
        await driverReadiness(trx, locationId, {
          id: command.shiftId,
          employeeId: shift.employee_id,
        }),
        name?.display_name ?? 'This driver',
      );
      const plan = (await loadPlans(trx, locationId, command.shiftId)).get(command.shiftId);
      if (!plan?.orderIds.length || plan.version !== command.expectedVersion) throw changed();
      if (!plan.orderIds.every((id) => preIds.includes(id))) throw changed();
      const now = this.clock.now();
      const found = new Map(
        (
          await loadCandidates(trx, locationId, resolved.auto.kitchenMinutes, now, plan.orderIds)
        ).map((c) => [c.card.id, c]),
      );
      // A held order was taken off on purpose: the run is not what the driver should take.
      const held = await trx
        .selectFrom('delivery_plan_holds')
        .select('order_id')
        .where('location_id', '=', locationId)
        .where('order_id', 'in', plan.orderIds)
        .executeTakeFirst();
      if (held) throw changed();
      // Stops whose order left (cancelled, now pickup, departed by hand) are hidden from the
      // phone and stay in the table until the next planner run without moving the version:
      // leave with what the phone showed.
      const shown = plan.orderIds.filter((id) => found.has(id));
      if (!shown.length) throw changed();
      const stops: { orderId: string; expectedRevision: number }[] = [];
      for (const id of shown) {
        const candidate = found.get(id);
        if (!candidate) throw changed();
        let snapshot = candidate.snapshot;
        if (snapshot.fulfillmentStatus === 'IN_PRODUCTION') {
          if (!command.foodInHand)
            throw new DispatchPlanError(
              'FOOD_NOT_READY',
              snapshot.displayNumber === null
                ? messages.FOOD_NOT_READY
                : `Order ${String(snapshot.displayNumber)} is not marked ready. Confirm the food is in your bag.`,
            );
          snapshot = await this.markReady(trx, snapshot, context.actor, now);
        }
        stops.push({ orderId: id, expectedRevision: snapshot.revision });
      }
      return { kind: 'depart' as const, stops, shiftVersion: shift.version };
    });
    if (step.kind === 'done') return step.answer;
    // An earlier attempt already left (its answer was lost before step 3): use that run.
    const run =
      step.kind === 'departed'
        ? { runId: step.runId, version: step.version }
        : await new DispatchStore(this.db, this.clock, this.ids).execute(
            locationId,
            {
              type: 'DEPART',
              runId: command.runId,
              shiftId: command.shiftId,
              expectedShiftVersion: step.shiftVersion,
              stops: step.stops,
            },
            { actor: context.actor, key: departKey, canManage: true },
          );
    return this.db.transaction().execute(async (trx) => {
      await lockLocation(trx, locationId);
      const prior = await this.prior(trx, locationId, context.key, hash);
      if (prior) return prior;
      const now = this.clock.now();
      const plan = (await loadPlans(trx, locationId, command.shiftId)).get(command.shiftId);
      let planVersion = plan?.version ?? null;
      if (plan?.orderIds.length) {
        await removeStops(trx, locationId, plan.shiftId, plan.orderIds);
        planVersion = await savePlan(
          trx,
          locationId,
          now,
          { ...plan, orderIds: [] },
          { ...plan, orderIds: [], waitMinutes: 0 },
        );
      }
      const answer: DispatchPlanSaved = { ok: true, runId: run.runId, runVersion: run.version };
      await this.record(trx, locationId, now, {
        type: 'START',
        shiftId: command.shiftId,
        orderId: null,
        context,
        hash,
        detail: {
          shiftId: command.shiftId,
          runId: run.runId,
          runVersion: run.version,
          planVersion,
          answer,
        },
      });
      return answer;
    });
  }

  private async markReady(
    trx: Transaction<Database>,
    order: OrderSnapshot,
    actor: CommandContext['actor'],
    now: Date,
  ): Promise<OrderSnapshot> {
    const events: OrderEventBody[] = [{ type: 'OrderReady' }];
    const state = applyOrderEvents(
      {
        channel: order.channel,
        fulfillment: order.fulfillment,
        cart: order.cart,
        fulfillmentStatus: order.fulfillmentStatus,
        paymentStatus: order.paymentStatus,
      },
      events,
    );
    return new OrderStore(this.db, this.clock, this.ids).reviseInTransaction(
      trx,
      order.id,
      order.revision,
      {
        snapshot: {
          ...order,
          fulfillmentStatus: state.fulfillmentStatus,
          revision: order.revision + 1,
          updatedAt: now.toISOString(),
        },
        events,
        actor,
        occurredAt: now,
      },
    );
  }
}
