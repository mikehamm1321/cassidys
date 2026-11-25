import {
  OrderEventSchema,
  OrderSnapshotSchema,
  ScheduledFireCommandSchema,
  type FulfillmentStatus,
  type OrderActor,
  type OrderEvent,
  type OrderEventBody,
  type OrderSnapshot,
  type OrderSummary,
  type QuoteOk,
} from '@cassidys/contracts';
import { businessDate, type Clock, type IdGen } from '@cassidys/domain';
import type { Insertable, Transaction } from 'kysely';
import { sql } from 'kysely';
import type { Db } from '../db';
import { OutboxQueue } from '../outbox/queue';
import type { Database } from '../schema';
import { routeProduction } from '../production/routing';
import {
  COUNTER_LIST_STATUSES,
  counterItemsFor,
  orderHasKitchenFood,
} from '../production/shop-stations';
import {
  ScheduledPaperStore,
  enqueueAdvanceNotice,
  enqueueScheduledPaper,
  releaseAdvanceNotice,
} from '../production/scheduled-paper';
import { releaseFromPlans } from '../delivery/dispatch-plans';

/** The statuses an order can wait on a planned run in (the planner's own list). */
const PLANNABLE_STATUSES: ReadonlySet<string> = new Set(['IN_PRODUCTION', 'READY']);
/** Steps that mean the food left the shop. */
const HANDED_OVER_STATUSES: ReadonlySet<string> = new Set(['OUT_FOR_DELIVERY', 'DELIVERED']);

export class OrderNotFoundError extends Error {
  override readonly name = 'OrderNotFoundError';
  constructor(readonly orderId: string) {
    super(`Order ${orderId} not found`);
  }
}
export class OrderCustomerConflictError extends Error {
  override readonly name = 'OrderCustomerConflictError';
}
export class OrderDispatchConflictError extends Error {
  override readonly name = 'OrderDispatchConflictError';
}
export class OrderPaymentConflictError extends Error {
  override readonly name = 'OrderPaymentConflictError';
}

export class OrderRevisionConflictError extends Error {
  override readonly name = 'OrderRevisionConflictError';
  constructor(
    readonly orderId: string,
    readonly expectedRevision: number,
    readonly actualRevision: number,
  ) {
    super(
      `Order ${orderId} changed: expected revision ${expectedRevision}, found ${actualRevision}`,
    );
  }
}

/** One accepted change to an order: the events and the state they produced. */
/**
 * A manager approval the write spends (M6-T10d): checked by the API, spent here inside the
 * order write's transaction, so a write that fails keeps it and two writes cannot share it.
 */
export interface OrderApproval {
  overrideId: string;
  permission: string;
  /** Only the session that asked for the approval may spend it. */
  sessionId: string;
  /** Hash of the change the manager approved. */
  challenge: string;
}

/** The approval was spent, expired, or is not for this change or session. */
export class OrderApprovalSpentError extends Error {
  constructor(readonly overrideId: string) {
    super('That manager approval was already used, has expired, or is for another change');
    this.name = 'OrderApprovalSpentError';
  }
}

export interface OrderWrite {
  /** A manager approval this write spends (M6-T10d). */
  approval?: OrderApproval;
  /** Eligibility was resolved against this exact CRM version; lock it until commit. */
  customerGuard?: { id: string; version: number };
  /** State after the events; `snapshot.revision` is the revision being written. */
  snapshot: OrderSnapshot;
  events: readonly OrderEventBody[];
  actor: OrderActor;
  /** Device time of the change. */
  occurredAt: Date;
  /** Hash of the request's idempotency scope and key (R-10), so a replay finds it. */
  requestKey?: string;
}

export interface ReviseOptions {
  /** Internal dispatch transaction only: assigned fulfillment changes use the run commands. */
  dispatchRunId?: string;
  /**
   * Give the order its business date (YYYY-MM-DD) and the next display number of the
   * counter `counterKey` (default: that date) if it has none yet. Continuous numbering
   * (Q-15) uses one counter forever, but the order still keeps its real business date.
   */
  allocateDisplayNumber?: { businessDate: string; counterKey?: string };
}

/**
 * How a release numbers an order taken ahead (Q-79): the counter to draw from. Absent
 * `counterKey`, the release day's own counter (daily numbering, Q-15).
 */
export interface ReleaseNumbering {
  counterKey?: string;
}

export interface ListOrdersOptions {
  scheduled?: 'ONLY' | 'NONE';
  statuses?: readonly FulfillmentStatus[];
  /** Only this channel (the AI review queue asks for AI_PHONE drafts, M7-T05). */
  channel?: OrderSummary['channel'];
  limit?: number;
}

/** Realtime topic for a location's orders (BLUEPRINT §11.3). */
export const ordersTopic = (locationId: string): string => `orders.${locationId}`;

/**
 * Event store + read model for orders (ADR-0005, M3-T01).
 *
 * Every write runs in one transaction: lock the `orders` row, check the
 * expected revision, append the events (gapless `seq`), append the revision
 * snapshot, rewrite the relational projection of the current revision, and
 * enqueue an outbox event for the realtime hub. Pricing happens before the
 * write (the caller folds events and prices the cart); the store never
 * computes money.
 */
export class OrderStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly idGen: IdGen,
    private readonly options: {
      scheduleLeadMinutes?: number;
      /** Refuse to fire food when no kitchen station is turned on (a live hub; R-01). */
      requireKitchenStation?: boolean;
    } = {},
  ) {}

  async create(write: OrderWrite): Promise<OrderSnapshot> {
    const { snapshot, events } = write;
    if (snapshot.revision !== 1) throw new Error('A new order starts at revision 1');
    if (events[0]?.type !== 'OrderDrafted') throw new Error('A new order starts with OrderDrafted');
    return this.db.transaction().execute(async (trx) => {
      const now = this.clock.now();
      await this.lockCustomer(trx, write);
      await trx
        .insertInto('orders')
        .values({
          ...orderRow(snapshot, now),
          created_device_id: write.actor.deviceId,
          created_employee_id: write.actor.employeeId,
          created_at: now,
        })
        .execute();
      await this.appendRevision(trx, write, 1, now, 'order.created');
      return snapshot;
    });
  }

  /**
   * Append a revision; throws OrderRevisionConflictError when `expectedRevision`
   * is stale. With `allocateDisplayNumber`, the order takes the next number of
   * that business date inside the same transaction (M3-T04).
   */
  async revise(
    orderId: string,
    expectedRevision: number,
    write: OrderWrite,
    options: ReviseOptions = {},
  ): Promise<OrderSnapshot> {
    return this.db
      .transaction()
      .execute((trx) => this.reviseInTransaction(trx, orderId, expectedRevision, write, options));
  }

  /**
   * Compose order events, projections and notifications with another durable operation.
   * The caller owns commit/rollback. For multiple orders, lock all order rows in sorted
   * ID order before taking any location/shift locks; never acquire another order later.
   * Pricing and event reduction remain the caller's responsibility, as with revise().
   */
  async reviseInTransaction(
    trx: Transaction<Database>,
    orderId: string,
    expectedRevision: number,
    write: OrderWrite,
    options: ReviseOptions = {},
  ): Promise<OrderSnapshot> {
    if (write.snapshot.id !== orderId) throw new Error('Snapshot id does not match the order');
    if (write.snapshot.revision !== expectedRevision + 1) {
      throw new Error(`Snapshot revision must be ${expectedRevision + 1}`);
    }
    const current = await trx
      .selectFrom('orders')
      .select(['revision', 'fulfillment_status', 'total_cents'])
      .where('id', '=', orderId)
      .where('location_id', '=', write.snapshot.locationId)
      .forUpdate()
      .executeTakeFirst();
    if (current === undefined) throw new OrderNotFoundError(orderId);
    if (current.revision !== expectedRevision) {
      throw new OrderRevisionConflictError(orderId, expectedRevision, current.revision);
    }
    const nextTotal = write.snapshot.quote.ok ? write.snapshot.quote.totalCents : null;
    if (
      nextTotal !== current.total_cents ||
      ['CANCELLED', 'COMPLETED'].includes(write.snapshot.fulfillmentStatus)
    ) {
      const pending = await trx
        .selectFrom('payment_attempts')
        .select('id')
        .where('order_id', '=', orderId)
        .where('state', '=', 'RESERVED')
        .executeTakeFirst();
      if (pending)
        throw new OrderPaymentConflictError(
          'Resolve the payment reservation before changing the total or closing the order',
        );
    }
    if (nextTotal !== current.total_cents) {
      // What is still paid: an undone payment and its reversal add up to nothing (M6-T06b),
      // so an order whose payments were all taken back can change like any unpaid order.
      const paid = await trx
        .selectFrom('payments')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('cents'))
        .where('order_id', '=', orderId)
        .executeTakeFirstOrThrow();
      if (Number(paid.cents) !== 0)
        throw new OrderPaymentConflictError(
          'An order with a captured payment needs a payment adjustment before changing its total',
        );
    }
    // Completing a settled, delivered stop does not release or alter its run assignment.
    const completingDelivered =
      current.fulfillment_status === 'DELIVERED' &&
      write.snapshot.fulfillmentStatus === 'COMPLETED';
    if (current.fulfillment_status !== write.snapshot.fulfillmentStatus && !completingDelivered) {
      const assignment = await trx
        .selectFrom('delivery_run_stops')
        .select('run_id')
        .where('location_id', '=', write.snapshot.locationId)
        .where('order_id', '=', orderId)
        .where('active', '=', true)
        .executeTakeFirst();
      if (assignment && assignment.run_id !== options.dispatchRunId)
        throw new OrderDispatchConflictError('Use the assigned run to change delivery fulfillment');
    }
    let effective = write;
    const allocate = options.allocateDisplayNumber;
    if (allocate !== undefined && write.snapshot.displayNumber === null) {
      const displayNumber = await this.nextDisplayNumber(
        trx,
        write.snapshot.locationId,
        allocate.counterKey ?? allocate.businessDate,
      );
      effective = {
        ...write,
        snapshot: { ...write.snapshot, displayNumber, businessDate: allocate.businessDate },
      };
    }
    // After number allocation, lock location then customer, matching CRM saves.
    // Scheduled pickups also allocate before locking location for paper enqueue.
    await this.lockCustomer(trx, write);
    // Backlog 19: a delivery marked out (or delivered) by hand from the open-orders board,
    // outside any run, leaves its planned run in this same transaction: the food is gone
    // with somebody, so no driver may be shown it. A run's own departure clears its plan
    // itself. A cancel or a change to pickup keeps the planner's own rule (the stop stays
    // hidden at the same version until the next planner run, which the order routes start
    // at once), so a driver leaves with what the phone showed.
    if (
      options.dispatchRunId === undefined &&
      PLANNABLE_STATUSES.has(current.fulfillment_status) &&
      HANDED_OVER_STATUSES.has(write.snapshot.fulfillmentStatus)
    )
      await releaseFromPlans(trx, this.idGen, write.snapshot.locationId, orderId, this.clock.now());
    const last = await trx
      .selectFrom('order_events')
      .select(({ fn }) => fn.max<number | null>('seq').as('seq'))
      .where('order_id', '=', orderId)
      .executeTakeFirst();
    const now = this.clock.now();
    await trx
      .updateTable('orders')
      .set(orderRow(effective.snapshot, now))
      .where('id', '=', orderId)
      .execute();
    await this.appendRevision(trx, effective, (last?.seq ?? 0) + 1, now, 'order.revised');
    return effective.snapshot;
  }

  /** The customer the write attached is still at the version it was read at (lock: location, then customer). */
  private async lockCustomer(trx: Transaction<Database>, write: OrderWrite): Promise<void> {
    if (write.customerGuard === undefined) return;
    await trx
      .selectFrom('locations')
      .select('id')
      .where('id', '=', write.snapshot.locationId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const customer = await trx
      .selectFrom('customers')
      .select('version')
      .where('id', '=', write.customerGuard.id)
      .where('location_id', '=', write.snapshot.locationId)
      .forShare()
      .executeTakeFirst();
    if (customer?.version !== write.customerGuard.version)
      throw new OrderCustomerConflictError('Customer changed before the order was saved');
  }

  /** Per-location, per-business-day counter under a row lock (BLUEPRINT §10.2 rule 3). */
  private async nextDisplayNumber(
    trx: Transaction<Database>,
    locationId: string,
    businessDate: string,
  ): Promise<number> {
    await trx
      .insertInto('order_counters')
      .values({ location_id: locationId, business_date: businessDate, last_number: 0 })
      .onConflict((oc) => oc.columns(['location_id', 'business_date']).doNothing())
      .execute();
    const row = await trx
      .selectFrom('order_counters')
      .select('last_number')
      .where('location_id', '=', locationId)
      .where('business_date', '=', businessDate)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const next = row.last_number + 1;
    await trx
      .updateTable('order_counters')
      .set({ last_number: next })
      .where('location_id', '=', locationId)
      .where('business_date', '=', businessDate)
      .execute();
    return next;
  }

  async get(orderId: string): Promise<OrderSnapshot | undefined> {
    const row = await this.db
      .selectFrom('orders')
      .innerJoin('order_revisions', (join) =>
        join
          .onRef('order_revisions.order_id', '=', 'orders.id')
          .onRef('order_revisions.revision', '=', 'orders.revision'),
      )
      .select('order_revisions.snapshot')
      .where('orders.id', '=', orderId)
      .executeTakeFirst();
    return row === undefined ? undefined : OrderSnapshotSchema.parse(row.snapshot);
  }

  /**
   * Note 4 (owner, 2026-11-25): whether any paper for this order went to the kitchen (a
   * ticket, the morning paper of an order for later, an advance notice). An order never fired
   * may still have had its paper printed there.
   */
  async kitchenHasPaper(orderId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('production_tickets')
      .select('id')
      .where('order_id', '=', orderId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The full event stream, oldest first. */
  async events(orderId: string): Promise<OrderEvent[]> {
    const rows = await this.db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', orderId)
      .orderBy('seq')
      .execute();
    return rows.map((r) =>
      OrderEventSchema.parse({
        eventId: r.id,
        orderId: r.order_id,
        locationId: r.location_id,
        revision: r.revision,
        seq: r.seq,
        deviceId: r.device_id,
        employeeId: r.employee_id,
        occurredAt: r.occurred_at.toISOString(),
        recordedAt: r.recorded_at.toISOString(),
        event: r.payload,
      }),
    );
  }

  /** Add missing jobs for accepted orders from before T10; retain queued retry/dead-letter state. */
  async reconcileScheduled(locationId: string): Promise<number> {
    const candidates = await this.db
      .selectFrom('orders')
      .select('id')
      .where('location_id', '=', locationId)
      .where('fulfillment_status', '=', 'ACCEPTED')
      .where('scheduled_at', 'is not', null)
      .execute();
    let added = 0;
    for (const candidate of candidates) {
      added += await this.db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom('orders as o')
          .innerJoin('order_revisions as r', (join) =>
            join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
          )
          .select('r.snapshot')
          .where('o.id', '=', candidate.id)
          .where('o.fulfillment_status', '=', 'ACCEPTED')
          .where('o.scheduled_at', 'is not', null)
          .forUpdate('o')
          .executeTakeFirst();
        if (!row) return 0;
        const snapshot = OrderSnapshotSchema.parse(row.snapshot);
        const exists = await trx
          .selectFrom('outbox_events')
          .select('id')
          .where('location_id', '=', locationId)
          .where('event_type', '=', 'order.fire_due')
          .where(sql<string>`payload->>'orderId'`, '=', snapshot.id)
          .where(sql<string>`payload->>'expectedRevision'`, '=', String(snapshot.revision))
          .executeTakeFirst();
        if (exists) return 0;
        await this.enqueueScheduled(trx, snapshot);
        return 1;
      });
    }
    return added;
  }

  /**
   * How long before its scheduled time an order goes to the kitchen. The hub's own store is
   * built with the shop's lead (SCHEDULE_PREP_LEAD_MINUTES). The stores that only pass a
   * revision through (a payment, a refund, a dispatch step) are not, so they keep the lead
   * of the send this order already has for the same scheduled time; a payment must never
   * move the kitchen time (audit 2026-11-19, A5-03). Fifteen minutes only when neither is known.
   */
  private async scheduleLeadMs(
    trx: Transaction<Database>,
    snapshot: OrderSnapshot,
  ): Promise<number> {
    const configured = this.options.scheduleLeadMinutes;
    if (configured !== undefined) {
      if (!Number.isInteger(configured) || configured < 0 || configured > 360)
        throw new Error('Invalid schedule lead minutes');
      return configured * 60000;
    }
    const scheduledAt = snapshot.fulfillment.scheduledAt;
    if (scheduledAt !== undefined) {
      const earlier = await trx
        .selectFrom('outbox_events')
        .select('payload')
        .where('location_id', '=', snapshot.locationId)
        .where('event_type', '=', 'order.fire_due')
        .where(sql<string>`payload->>'orderId'`, '=', snapshot.id)
        .orderBy(sql`(payload->>'expectedRevision')::int`, 'desc')
        .limit(1)
        .executeTakeFirst();
      const payload = earlier?.payload as { scheduledAt?: unknown; fireAt?: unknown } | undefined;
      if (typeof payload?.scheduledAt === 'string' && typeof payload.fireAt === 'string') {
        const lead = Date.parse(payload.scheduledAt) - Date.parse(payload.fireAt);
        if (
          Date.parse(payload.scheduledAt) === Date.parse(scheduledAt) &&
          Number.isFinite(lead) &&
          lead >= 0 &&
          lead <= 360 * 60000
        )
          return lead;
      }
    }
    return 15 * 60000;
  }

  private async enqueueScheduled(
    trx: Transaction<Database>,
    snapshot: OrderSnapshot,
  ): Promise<void> {
    if (snapshot.fulfillmentStatus !== 'ACCEPTED' || snapshot.fulfillment.scheduledAt === undefined)
      return;
    const fireAt = new Date(
      Date.parse(snapshot.fulfillment.scheduledAt) - (await this.scheduleLeadMs(trx, snapshot)),
    );
    await OutboxQueue.enqueue(trx, {
      id: this.idGen.next(),
      locationId: snapshot.locationId,
      topic: `schedule.${snapshot.locationId}`,
      eventType: 'order.fire_due',
      availableAt: fireAt,
      payload: {
        orderId: snapshot.id,
        expectedRevision: snapshot.revision,
        scheduledAt: snapshot.fulfillment.scheduledAt,
        fireAt: fireAt.toISOString(),
      },
    });
  }

  async list(locationId: string, options: ListOrdersOptions = {}): Promise<OrderSummary[]> {
    let query = this.db
      .selectFrom('orders')
      .select([
        'id',
        'revision',
        'channel',
        'fulfillment_type',
        'fulfillment_status',
        'payment_status',
        'display_number',
        'business_date',
        'scheduled_at',
        'promised_at',
        'total_cents',
        'created_at',
        'updated_at',
        // Unpriced drafts have cart intent but no priced order_lines projection.
        sql<number | null>`(SELECT jsonb_array_length(r.snapshot->'cart'->'lines')
          FROM order_revisions r
          WHERE r.order_id = orders.id AND r.revision = orders.revision)`.as('line_count'),
        // What staff call an order that has no number yet (Q-79: "Sat 6:00 PM · Dana").
        sql<string | null>`(SELECT r.snapshot->'customer'->>'name'
          FROM order_revisions r
          WHERE r.order_id = orders.id AND r.revision = orders.revision)`.as('customer_name'),
      ])
      .where('location_id', '=', locationId)
      .limit(Math.min(options.limit ?? 100, 500));
    query =
      options.scheduled === 'ONLY'
        ? query.where('scheduled_at', 'is not', null).orderBy('scheduled_at')
        : query.orderBy('updated_at', 'desc');
    if (options.scheduled === 'NONE') query = query.where('scheduled_at', 'is', null);
    if (options.statuses !== undefined && options.statuses.length > 0) {
      query = query.where('fulfillment_status', 'in', [...options.statuses]);
    }
    if (options.channel !== undefined) query = query.where('channel', '=', options.channel);
    const rows = await query.execute();
    const location = await this.db
      .selectFrom('locations')
      .select('timezone')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const paperFailures = rows.length
      ? await this.db
          .selectFrom('outbox_events')
          .select(['payload', 'dead_at', 'event_type'])
          .where('location_id', '=', locationId)
          // The wall ticket's failures show here too (owner request 2026-11-09).
          .where('event_type', 'in', ['order.paper_due', 'order.advance_due'])
          .where('published_at', 'is', null)
          .where('last_error', 'is not', null)
          .where(
            sql<string>`payload->>'orderId'`,
            'in',
            rows.map((r) => r.id),
          )
          .execute()
      : [];
    const paperIssue = new Map<string, string>();
    // The day-of ticket's problem wins when both fail: it is the one the kitchen cooks from.
    for (const job of [
      ...paperFailures.filter((j) => j.event_type !== 'order.paper_due'),
      ...paperFailures.filter((j) => j.event_type === 'order.paper_due'),
    ])
      paperIssue.set(
        (job.payload as { orderId: string }).orderId,
        `${job.event_type === 'order.paper_due' ? 'Morning paper release' : 'Wall ticket'} ${job.dead_at ? 'needs attention' : 'retrying'}`,
      );
    const ids = rows
      .filter((r) => r.scheduled_at && r.fulfillment_status === 'ACCEPTED')
      .map((r) => r.id);
    const jobs = ids.length
      ? await this.db
          .selectFrom('outbox_events')
          .select(['payload', 'last_error', 'dead_at'])
          .where('location_id', '=', locationId)
          .where('event_type', '=', 'order.fire_due')
          .where(sql<string>`payload->>'orderId'`, 'in', ids)
          .execute()
      : [];
    const timing = new Map<string, { scheduledFireAt: string; scheduleIssue: string | null }>();
    for (const job of jobs) {
      const parsed = ScheduledFireCommandSchema.safeParse(job.payload);
      if (
        !parsed.success ||
        !rows.some(
          (r) => r.id === parsed.data.orderId && r.revision === parsed.data.expectedRevision,
        )
      )
        continue;
      timing.set(parsed.data.orderId, {
        scheduledFireAt: parsed.data.fireAt,
        scheduleIssue: job.dead_at
          ? 'Automatic kitchen send needs attention'
          : job.last_error
            ? 'Kitchen send retrying'
            : null,
      });
    }
    // Q-78: what the counter adds to the bag, from the hub's own routing (shop-stations.ts).
    const counter = await counterItemsFor(
      this.db,
      locationId,
      rows.filter((r) => COUNTER_LIST_STATUSES.includes(r.fulfillment_status)).map((r) => r.id),
    );
    return rows.map((r) => ({
      ...(counter.has(r.id) ? { counterItems: counter.get(r.id) } : {}),
      id: r.id,
      revision: r.revision,
      channel: r.channel as OrderSummary['channel'],
      fulfillmentType: r.fulfillment_type as OrderSummary['fulfillmentType'],
      fulfillmentStatus: r.fulfillment_status as FulfillmentStatus,
      paymentStatus: r.payment_status as OrderSummary['paymentStatus'],
      displayNumber: r.display_number,
      businessDate: r.business_date,
      scheduledAt: r.scheduled_at === null ? null : r.scheduled_at.toISOString(),
      promisedAt: r.promised_at?.toISOString() ?? null,
      scheduledFireAt: timing.get(r.id)?.scheduledFireAt ?? null,
      scheduleTimeZone: location.timezone,
      scheduleIssue: paperIssue.get(r.id) ?? timing.get(r.id)?.scheduleIssue ?? null,
      totalCents: r.total_cents,
      lineCount: r.line_count ?? 0,
      customerName: r.customer_name,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  /** Q-78: false when no kitchen station makes anything on it (salads, sides, drinks only). */
  hasKitchenFood(
    locationId: string,
    menuVersionId: string,
    quote: Pick<QuoteOk, 'lines' | 'complimentary'>,
  ): Promise<boolean> {
    return orderHasKitchenFood(this.db, locationId, menuVersionId, quote);
  }

  openKitchenDay(locationId: string, actor: OrderActor): Promise<void> {
    return new ScheduledPaperStore(this.db, this.clock, this.idGen).openDay(locationId, actor);
  }

  async activeKitchenOrderCount(locationId: string, excludeOrderId?: string): Promise<number> {
    const latest = this.db
      .selectFrom('production_tickets')
      .select('id')
      .distinctOn(['order_id', 'station_id'])
      .where('location_id', '=', locationId)
      .where('purpose', '=', 'PRODUCTION')
      .orderBy('order_id')
      .orderBy('station_id')
      .orderBy('order_revision', 'desc');
    let query = this.db
      .selectFrom('production_tickets as t')
      .innerJoin('orders as o', 'o.id', 't.order_id')
      .select('t.order_id')
      .distinct()
      .where('t.id', 'in', latest)
      .where('t.status', 'in', ['QUEUED', 'IN_PROGRESS'])
      .where('o.fulfillment_status', 'in', ['IN_PRODUCTION', 'READY']);
    if (excludeOrderId) query = query.where('t.order_id', '!=', excludeOrderId);
    return (await query.execute()).length;
  }

  /** Did the request with this key already write a revision of the order? (R-10) */
  async appliedRequest(orderId: string, requestKey: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('order_revisions')
      .select('revision')
      .where('order_id', '=', orderId)
      .where('request_key', '=', requestKey)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The wall ticket for an order taken for a later day (owner request 2026-11-09). */
  releaseAdvanceNotice(locationId: string, orderId: string): Promise<void> {
    return releaseAdvanceNotice(this.db, this.clock, this.idGen, locationId, orderId);
  }

  /**
   * The morning paper of a scheduled order. With `numbering` (Q-79), an order taken on an
   * earlier day takes its number first, so the paper prints it: this order and any other
   * unnumbered order due today scheduled before it, in time order, one transaction each.
   */
  async releaseScheduledPaper(
    locationId: string,
    orderId: string,
    numbering?: ReleaseNumbering,
  ): Promise<void> {
    if (numbering !== undefined) {
      const target = await this.db
        .selectFrom('orders')
        .select(['scheduled_at', 'display_number'])
        .where('id', '=', orderId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      if (target?.display_number === null && target.scheduled_at !== null) {
        const scheduledAt = target.scheduled_at;
        const earlier = await this.db
          .selectFrom('orders')
          .select('id')
          .where('location_id', '=', locationId)
          .where('display_number', 'is', null)
          .where('fulfillment_status', 'in', ['ACCEPTED', 'IN_PRODUCTION', 'READY'])
          .where('scheduled_at', 'is not', null)
          .where((eb) =>
            eb.or([
              eb('scheduled_at', '<', scheduledAt),
              eb.and([eb('scheduled_at', '=', scheduledAt), eb('id', '<', orderId)]),
            ]),
          )
          .orderBy('scheduled_at')
          .orderBy('id')
          .execute();
        for (const { id } of earlier) await this.numberForRelease(locationId, id, numbering);
        await this.numberForRelease(locationId, orderId, numbering);
      }
    }
    return new ScheduledPaperStore(this.db, this.clock, this.idGen).release(locationId, orderId);
  }

  /**
   * Give an order taken ahead its number, once, under its row lock and the counter's (Q-79):
   * only while it has none, is sent and not cancelled, its day has come and that day's
   * kitchen is open (the morning paper only prints then). A revision with no events; the
   * fire job of the old revision is skipped and the new revision's job replaces it.
   */
  private async numberForRelease(
    locationId: string,
    orderId: string,
    numbering: ReleaseNumbering,
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('orders as o')
        .innerJoin('order_revisions as r', (join) =>
          join.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
        )
        .innerJoin('locations as l', 'l.id', 'o.location_id')
        .select(['r.snapshot', 'l.timezone', 'l.business_day_cutoff'])
        .where('o.id', '=', orderId)
        .where('o.location_id', '=', locationId)
        .forUpdate('o')
        .executeTakeFirst();
      if (!row) return;
      const snapshot = OrderSnapshotSchema.parse(row.snapshot);
      const scheduledAt = snapshot.fulfillment.scheduledAt;
      if (
        snapshot.displayNumber !== null ||
        !['ACCEPTED', 'IN_PRODUCTION', 'READY'].includes(snapshot.fulfillmentStatus) ||
        scheduledAt === undefined
      )
        return;
      const now = this.clock.now();
      const today = businessDate(now, row.timezone, row.business_day_cutoff);
      if (businessDate(new Date(scheduledAt), row.timezone, row.business_day_cutoff) > today)
        return;
      const opened = await trx
        .selectFrom('kitchen_day_openings')
        .select('calendar_date')
        .where('location_id', '=', locationId)
        .where('calendar_date', '=', today)
        .executeTakeFirst();
      if (!opened) return;
      await this.reviseInTransaction(
        trx,
        orderId,
        snapshot.revision,
        {
          snapshot: { ...snapshot, revision: snapshot.revision + 1, updatedAt: now.toISOString() },
          events: [],
          actor: { deviceId: 'hub-scheduler', employeeId: null },
          occurredAt: now,
        },
        {
          allocateDisplayNumber: {
            businessDate: today,
            ...(numbering.counterKey === undefined ? {} : { counterKey: numbering.counterKey }),
          },
        },
      );
    });
  }

  private async appendRevision(
    trx: Transaction<Database>,
    write: OrderWrite,
    firstSeq: number,
    now: Date,
    eventType: 'order.created' | 'order.revised',
  ): Promise<void> {
    const { snapshot, events, actor } = write;
    if (write.approval !== undefined) {
      const a = write.approval;
      const used = await trx
        .updateTable('manager_overrides')
        .set({ consumed_at: now })
        .where('id', '=', a.overrideId)
        .where('location_id', '=', snapshot.locationId)
        .where('permission', '=', a.permission)
        .where('requested_by_session_id', '=', a.sessionId)
        .where('challenge', '=', a.challenge)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .returning('approved_by_employee_id')
        .executeTakeFirst();
      if (used === undefined) throw new OrderApprovalSpentError(a.overrideId);
      // Who approved what, with the order and revision it was used for.
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.idGen.next(),
          location_id: snapshot.locationId,
          actor_employee_id: used.approved_by_employee_id,
          device_id: actor.deviceId,
          action: 'MANAGER_OVERRIDE_USED',
          target_type: 'order',
          target_id: snapshot.id,
          reason: null,
          details: JSON.stringify({
            overrideId: a.overrideId,
            permission: a.permission,
            revision: snapshot.revision,
            challenge: a.challenge,
            requestedByEmployeeId: actor.employeeId,
          }),
          request_id: null,
        })
        .execute();
    }
    // A numbering revision (Q-79) carries no event: only the hub's number and day changed.
    if (events.length > 0)
      await trx
        .insertInto('order_events')
        .values(
          events.map((event, i) => ({
            id: this.idGen.next(),
            order_id: snapshot.id,
            location_id: snapshot.locationId,
            revision: snapshot.revision,
            seq: firstSeq + i,
            type: event.type,
            payload: JSON.stringify(event),
            device_id: actor.deviceId,
            employee_id: actor.employeeId,
            occurred_at: write.occurredAt,
            recorded_at: now,
          })),
        )
        .execute();
    await trx
      .insertInto('order_revisions')
      .values({
        order_id: snapshot.id,
        revision: snapshot.revision,
        snapshot: JSON.stringify(snapshot),
        device_id: actor.deviceId,
        employee_id: actor.employeeId,
        created_at: now,
        request_key: write.requestKey ?? null,
      })
      .execute();
    await this.projectCurrent(trx, snapshot);
    await routeProduction(
      trx,
      write,
      now,
      this.idGen,
      'PRODUCTION',
      this.options.requireKitchenStation === true,
    );
    await this.enqueueScheduled(trx, snapshot);
    await enqueueScheduledPaper(trx, snapshot, now, this.idGen);
    await enqueueAdvanceNotice(trx, snapshot, now, this.idGen);
    await OutboxQueue.enqueue(trx, {
      id: this.idGen.next(),
      locationId: snapshot.locationId,
      topic: ordersTopic(snapshot.locationId),
      eventType,
      payload: {
        orderId: snapshot.id,
        revision: snapshot.revision,
        fulfillmentStatus: snapshot.fulfillmentStatus,
        totalCents: snapshot.quote.ok ? snapshot.quote.totalCents : null,
        displayNumber: snapshot.displayNumber,
      },
    });
  }

  /** Rewrite the relational view of the current revision (lines, modifiers, adjustments). */
  private async projectCurrent(trx: Transaction<Database>, snapshot: OrderSnapshot): Promise<void> {
    const orderId = snapshot.id;
    await trx.deleteFrom('order_adjustments').where('order_id', '=', orderId).execute();
    await trx.deleteFrom('order_lines').where('order_id', '=', orderId).execute(); // cascades modifiers
    if (!snapshot.quote.ok) return; // Full unpriced meal remains in its durable snapshot/events.
    const notes = new Map(snapshot.cart.lines.map((l) => [l.lineId, l.note]));
    if (snapshot.quote.lines.length > 0) {
      await trx
        .insertInto('order_lines')
        .values(
          snapshot.quote.lines.map((line, sort) => ({
            order_id: orderId,
            line_id: line.lineId,
            sort,
            menu_item_id: line.itemId,
            variant_id: line.variantId,
            name_snapshot: line.itemName,
            variant_name: line.variantName,
            quantity: line.quantity,
            unit_cents: line.unitCents,
            extended_cents: line.extendedCents,
            discount_cents: line.discountCents,
            taxable_cents: line.taxableCents,
            tax_category_id: line.taxCategoryId,
            components: JSON.stringify(line.components),
            kitchen: JSON.stringify(line.kitchen),
            note: notes.get(line.lineId) ?? null,
          })),
        )
        .execute();
      const modifiers = snapshot.quote.lines.flatMap((line) =>
        line.components
          .filter((c) => c.modifierId !== undefined)
          .map((c, seq) => ({
            order_id: orderId,
            line_id: line.lineId,
            seq,
            modifier_id: c.modifierId ?? '',
            name_snapshot: c.label,
            portion: c.portion ?? 'WHOLE',
            action: c.action ?? 'ADD',
            price_delta_cents: c.cents,
          })),
      );
      if (modifiers.length > 0) {
        await trx.insertInto('order_line_modifiers').values(modifiers).execute();
      }
    }
    if (snapshot.quote.adjustments.length > 0) {
      await trx
        .insertInto('order_adjustments')
        .values(
          snapshot.quote.adjustments.map((a) => ({
            order_id: orderId,
            adjustment_id: a.id,
            kind: a.kind,
            label: a.label,
            cents: a.cents,
            line_ids: JSON.stringify(a.lineIds),
            requires_manager: a.requiresManager,
          })),
        )
        .execute();
    }
  }
}

type OrderRow = Omit<
  Insertable<Database['orders']>,
  'created_device_id' | 'created_employee_id' | 'created_at'
>;

function orderRow(snapshot: OrderSnapshot, now: Date): OrderRow {
  return {
    id: snapshot.id,
    location_id: snapshot.locationId,
    display_number: snapshot.displayNumber,
    business_date: snapshot.businessDate,
    channel: snapshot.channel,
    fulfillment_type: snapshot.fulfillment.type,
    fulfillment_status: snapshot.fulfillmentStatus,
    payment_status: snapshot.paymentStatus,
    customer_id: snapshot.customer?.customerId ?? null,
    scheduled_at:
      snapshot.fulfillment.scheduledAt === undefined
        ? null
        : new Date(snapshot.fulfillment.scheduledAt),
    promised_at: snapshot.promise ? new Date(snapshot.promise.promisedAt) : null,
    revision: snapshot.revision,
    menu_version_id: snapshot.menuVersionId,
    subtotal_cents: snapshot.quote.ok ? snapshot.quote.subtotalCents : null,
    discount_cents: snapshot.quote.ok ? snapshot.quote.discountCents : null,
    fee_cents: snapshot.quote.ok ? snapshot.quote.feeCents : null,
    tax_cents: snapshot.quote.ok ? snapshot.quote.taxCents : null,
    total_cents: snapshot.quote.ok ? snapshot.quote.totalCents : null,
    updated_at: now,
  };
}
