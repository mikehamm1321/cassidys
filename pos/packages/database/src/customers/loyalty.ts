import { sql } from 'kysely';
import {
  DEFAULT_LOYALTY_SETTINGS,
  LoyaltyAdjustRequestSchema,
  LoyaltySettingsSchema,
  type LoyaltyAccount,
  type LoyaltyAdjustRequest,
  type LoyaltyEntry,
  type LoyaltyExport,
  type LoyaltyMembershipEvent,
  type LoyaltySettings,
  type LoyaltySettleResult,
} from '@cassidys/contracts';
import {
  earnedPoints,
  earningBaseCents,
  reversalFor,
  type Clock,
  type IdGen,
} from '@cassidys/domain';
import type { Db } from '../db';

/**
 * M8-T10a loyalty points store: the switch and rate (kept with the location), the consent log
 * and the append-only ledger. It never writes an order, a payment or the money ledger; it only
 * reads completed orders and recorded refunds.
 *
 * Every write for one customer first locks the customer row (FOR NO KEY UPDATE: new orders
 * for the customer are not held up), so two settles, a settle and a correction, or a settle
 * and an erasure run one after the other. The database adds the last word: one EARN per
 * order, one REVERSE per refund, no balance below zero.
 */

/** The key in `locations.settings` that holds the loyalty switch and rate. */
const SETTINGS_KEY = 'loyalty';
/** Rows the sweep reads per page; one sweep walks every page of its window. */
const SWEEP_BATCH = 500;

export class LoyaltyError extends Error {
  constructor(
    readonly kind:
      | 'CUSTOMER_NOT_FOUND'
      | 'ORDER_NOT_FOUND'
      | 'NOT_COMPLETED'
      | 'NOT_JOINED'
      | 'BALANCE_TOO_LOW'
      | 'CONFLICT',
    message: string,
  ) {
    super(message);
  }
}

/** Who did it, for the consent log and the audit log. */
export interface LoyaltyActor {
  employeeId: string;
  deviceId: string;
  requestId?: string | null;
}

export function loyaltySettingsFrom(settings: Record<string, unknown>): LoyaltySettings {
  const parsed = LoyaltySettingsSchema.safeParse(settings[SETTINGS_KEY]);
  // Anything unreadable is the safe default: off.
  return parsed.success ? parsed.data : { ...DEFAULT_LOYALTY_SETTINGS };
}

interface EntryRow {
  id: string;
  kind: 'EARN' | 'REVERSE' | 'ADJUST';
  points: number;
  order_id: string | null;
  refund_id: string | null;
  reason: string | null;
  employee_id: string | null;
  base_cents: number | null;
  points_per_dollar: number | null;
  refund_cents: number | null;
  order_total_cents: number | null;
  clamped_points: number;
  created_at: Date;
  display_number: number | null;
}

/** The `reason` a REVERSE carries when it takes back an order cancelled after the sale. */
const ORDER_CANCELLED = 'ORDER_CANCELLED';

function toEntry(r: EntryRow): LoyaltyEntry {
  // A cancelled order's reversal says so as its cause; `reason` stays a correction's text.
  const cancelled = r.kind === 'REVERSE' && r.refund_id === null && r.reason === ORDER_CANCELLED;
  return {
    id: r.id,
    kind: r.kind,
    points: r.points,
    orderId: r.order_id,
    orderNumber: r.display_number,
    refundId: r.refund_id,
    reason: cancelled ? null : r.reason,
    employeeId: r.employee_id,
    baseCents: r.base_cents,
    pointsPerDollar: r.points_per_dollar,
    refundCents: r.refund_cents,
    orderTotalCents: r.order_total_cents,
    clampedPoints: r.clamped_points,
    ...(cancelled ? { cause: ORDER_CANCELLED } : {}),
    at: r.created_at.toISOString(),
  };
}

/** The customer's entries, newest first (inside the caller's transaction). */
async function entriesOf(db: Db, locationId: string, customerId: string): Promise<LoyaltyEntry[]> {
  const rows = await db
    .selectFrom('loyalty_entries as e')
    .leftJoin('orders as o', (j) =>
      j.onRef('o.location_id', '=', 'e.location_id').onRef('o.id', '=', 'e.order_id'),
    )
    .select([
      'e.id',
      'e.kind',
      'e.points',
      'e.order_id',
      'e.refund_id',
      'e.reason',
      'e.employee_id',
      'e.base_cents',
      'e.points_per_dollar',
      'e.refund_cents',
      'e.order_total_cents',
      'e.clamped_points',
      'e.created_at',
      'o.display_number',
    ])
    .where('e.location_id', '=', locationId)
    .where('e.customer_id', '=', customerId)
    .orderBy('e.seq', 'desc')
    .execute();
  return rows.map(toEntry);
}

/** The consent log, newest first. */
async function membershipsOf(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<LoyaltyMembershipEvent[]> {
  const rows = await db
    .selectFrom('loyalty_memberships')
    .select(['action', 'employee_id', 'recorded_at'])
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .orderBy('seq', 'desc')
    .execute();
  return rows.map((m) => ({
    action: m.action,
    employeeId: m.employee_id,
    at: m.recorded_at.toISOString(),
  }));
}

async function balanceOf(db: Db, locationId: string, customerId: string): Promise<number> {
  const row = await db
    .selectFrom('loyalty_entries')
    .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('points'), sql<number>`0`).as('balance'))
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .executeTakeFirstOrThrow();
  // sum() of integers is a bigint, which db.ts parses to a number.
  return row.balance;
}

/**
 * Whether the customer's latest answer is a yes: now, or as it stood at `at` (inclusive).
 */
async function memberAt(
  db: Db,
  locationId: string,
  customerId: string,
  at?: Date,
): Promise<boolean> {
  let query = db
    .selectFrom('loyalty_memberships')
    .select('action')
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId);
  if (at !== undefined) query = query.where('recorded_at', '<=', at);
  const latest = await query.orderBy('seq', 'desc').limit(1).executeTakeFirst();
  return latest?.action === 'JOIN';
}

/** The loyalty part of a customer's data export (privacy store, same snapshot). */
export async function loyaltyExportFor(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<LoyaltyExport> {
  const memberships = await membershipsOf(db, locationId, customerId);
  return {
    member: memberships[0]?.action === 'JOIN',
    balance: await balanceOf(db, locationId, customerId),
    memberships,
    entries: await entriesOf(db, locationId, customerId),
  };
}

/**
 * Erasure (privacy store, inside its transaction): remove the customer's consent log and
 * ledger. The append-only triggers let a DELETE through only while `cassidys.privacy_erasure`
 * names this very customer, and only for this transaction.
 */
export async function eraseLoyaltyFor(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<void> {
  await sql`SELECT set_config('cassidys.privacy_erasure', ${customerId}, true)`.execute(db);
  await db
    .deleteFrom('loyalty_entries')
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .execute();
  await db
    .deleteFrom('loyalty_memberships')
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .execute();
  await sql`SELECT set_config('cassidys.privacy_erasure', '', true)`.execute(db);
}

export interface LoyaltySweepResult {
  /** Orders looked at. */
  orders: number;
  /** EARN entries written. */
  earned: number;
  /** REVERSE entries written. */
  reversed: number;
}

export class LoyaltyStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  async settings(locationId: string): Promise<LoyaltySettings> {
    const row = await this.db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', locationId)
      .executeTakeFirst();
    return loyaltySettingsFrom(row?.settings ?? {});
  }

  /** Change the switch or rate; the change and who made it go on the audit log together. */
  async saveSettings(
    locationId: string,
    next: LoyaltySettings,
    actor: LoyaltyActor,
  ): Promise<LoyaltySettings> {
    const value = LoyaltySettingsSchema.parse(next);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const before = loyaltySettingsFrom(row.settings);
      if (before.enabled === value.enabled && before.pointsPerDollar === value.pointsPerDollar)
        return before;
      const now = this.clock.now();
      await trx
        .updateTable('locations')
        .set({
          settings: sql`settings || ${JSON.stringify({ [SETTINGS_KEY]: value })}::jsonb`,
          updated_at: now,
        })
        .where('id', '=', locationId)
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'LOYALTY_SETTINGS_CHANGED',
          target_type: 'location',
          target_id: locationId,
          reason: null,
          details: JSON.stringify({ before, after: value }),
          request_id: actor.requestId ?? null,
        })
        .execute();
      return value;
    });
  }

  /** Balance and history; undefined when there is no such customer. */
  async account(locationId: string, customerId: string): Promise<LoyaltyAccount | undefined> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const exists = await trx
          .selectFrom('customers')
          .select('id')
          .where('location_id', '=', locationId)
          .where('id', '=', customerId)
          .executeTakeFirst();
        if (!exists) return undefined;
        return this.read(trx, locationId, customerId);
      });
  }

  private async read(db: Db, locationId: string, customerId: string): Promise<LoyaltyAccount> {
    const memberships = await membershipsOf(db, locationId, customerId);
    const member = memberships[0]?.action === 'JOIN';
    return {
      customerId,
      member,
      joinedAt: member ? (memberships[0]?.at ?? null) : null,
      balance: await balanceOf(db, locationId, customerId),
      entries: await entriesOf(db, locationId, customerId),
      memberships,
    };
  }

  /** Lock the customer for this transaction; false when there is no such customer. */
  private async lock(db: Db, locationId: string, customerId: string): Promise<boolean> {
    const row = await db
      .selectFrom('customers')
      .select('id')
      .where('location_id', '=', locationId)
      .where('id', '=', customerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Record the customer's yes (JOIN) or no (LEAVE). Recording the answer they already gave
   * changes nothing (a second press is harmless). Leaving keeps the history.
   */
  async setMembership(
    locationId: string,
    customerId: string,
    action: 'JOIN' | 'LEAVE',
    actor: LoyaltyActor,
  ): Promise<LoyaltyAccount> {
    return this.db.transaction().execute(async (trx) => {
      if (!(await this.lock(trx, locationId, customerId)))
        throw new LoyaltyError('CUSTOMER_NOT_FOUND', 'Customer not found');
      const member = await memberAt(trx, locationId, customerId);
      if (member !== (action === 'JOIN'))
        await trx
          .insertInto('loyalty_memberships')
          .values({
            id: this.ids.next(),
            location_id: locationId,
            customer_id: customerId,
            action,
            employee_id: actor.employeeId,
            device_id: actor.deviceId,
            recorded_at: this.clock.now(),
          })
          .execute();
      return this.read(trx, locationId, customerId);
    });
  }

  /**
   * A manager's correction with a reason, once per request key (a repeat answers the entry
   * already written). Only for a customer who joined at some point; never below zero. The
   * audit log gets the points, not the reason: a typed reason can hold personal details,
   * and the audit log outlives an erasure while the entry does not.
   */
  async adjust(
    locationId: string,
    customerId: string,
    input: LoyaltyAdjustRequest,
    actor: LoyaltyActor,
    requestKey: string,
  ): Promise<{ account: LoyaltyAccount; entry: LoyaltyEntry; created: boolean }> {
    const body = LoyaltyAdjustRequestSchema.parse(input);
    return this.db.transaction().execute(async (trx) => {
      if (!(await this.lock(trx, locationId, customerId)))
        throw new LoyaltyError('CUSTOMER_NOT_FOUND', 'Customer not found');
      const prior = await trx
        .selectFrom('loyalty_entries')
        .select(['id', 'customer_id'])
        .where('location_id', '=', locationId)
        .where('request_key', '=', requestKey)
        .executeTakeFirst();
      if (prior) {
        if (prior.customer_id !== customerId)
          throw new LoyaltyError('CONFLICT', 'This request was already used for another customer');
        const account = await this.read(trx, locationId, customerId);
        const entry = account.entries.find((e) => e.id === prior.id);
        if (!entry) throw new LoyaltyError('CONFLICT', 'Correction not found');
        return { account, entry, created: false };
      }
      const joined = await trx
        .selectFrom('loyalty_memberships')
        .select('id')
        .where('location_id', '=', locationId)
        .where('customer_id', '=', customerId)
        .where('action', '=', 'JOIN')
        .limit(1)
        .executeTakeFirst();
      if (!joined)
        throw new LoyaltyError('NOT_JOINED', 'This customer has not joined loyalty points');
      const balance = await balanceOf(trx, locationId, customerId);
      if (balance + body.points < 0)
        throw new LoyaltyError(
          'BALANCE_TOO_LOW',
          `The balance is ${String(balance)} points; you cannot take away more than that`,
        );
      const id = this.ids.next();
      const now = this.clock.now();
      await trx
        .insertInto('loyalty_entries')
        .values({
          id,
          location_id: locationId,
          customer_id: customerId,
          kind: 'ADJUST',
          points: body.points,
          order_id: null,
          refund_id: null,
          reason: body.reason,
          employee_id: actor.employeeId,
          device_id: actor.deviceId,
          base_cents: null,
          points_per_dollar: null,
          refund_cents: null,
          order_total_cents: null,
          request_key: requestKey,
          created_at: now,
        })
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'LOYALTY_ADJUSTED',
          target_type: 'customer',
          target_id: customerId,
          reason: null,
          details: JSON.stringify({
            entryId: id,
            points: body.points,
            balanceAfter: balance + body.points,
          }),
          request_id: actor.requestId ?? null,
        })
        .execute();
      const account = await this.read(trx, locationId, customerId);
      const entry = account.entries.find((e) => e.id === id);
      if (!entry) throw new LoyaltyError('CONFLICT', 'Correction not found');
      return { account, entry, created: true };
    });
  }

  /**
   * Settle points for one order; safe to call any number of times, from two hubs at once.
   *
   * For a COMPLETED order whose customer had joined when it completed and is still a member,
   * with loyalty switched on: write its EARN once. Then, whenever the order has an EARN,
   * write one REVERSE for each recorded refund not yet reversed (also with loyalty off or the
   * customer gone from the programme: points for money given back are always taken back).
   *
   * For a CANCELLED order with an EARN (cancelled after the sale, Q-81: the money is undone,
   * not refunded): one REVERSE for all the points not yet taken back, once. A cancelled order
   * without an EARN never earned: NOT_COMPLETED, as before.
   */
  async settle(locationId: string, orderId: string): Promise<LoyaltySettleResult> {
    return this.db.transaction().execute(async (trx) => {
      const order = await trx
        .selectFrom('orders')
        .select([
          'id',
          'customer_id',
          'fulfillment_status',
          'subtotal_cents',
          'discount_cents',
          'total_cents',
          'updated_at',
        ])
        .where('location_id', '=', locationId)
        .where('id', '=', orderId)
        .executeTakeFirst();
      if (!order) throw new LoyaltyError('ORDER_NOT_FOUND', 'Order not found');
      const earnOf = () =>
        trx
          .selectFrom('loyalty_entries')
          .select(['id', 'customer_id', 'points'])
          .where('order_id', '=', orderId)
          .where('kind', '=', 'EARN')
          .executeTakeFirst();
      const cancelled = order.fulfillment_status === 'CANCELLED';
      const earned = await earnOf();
      if (order.fulfillment_status !== 'COMPLETED' && !(cancelled && earned !== undefined))
        throw new LoyaltyError('NOT_COMPLETED', 'Points are settled only for completed orders');
      // Reversals follow the points: the customer who earned them, even if the order's
      // customer was changed afterwards.
      const customerId = earned?.customer_id ?? order.customer_id;
      const empty = (outcome: LoyaltySettleResult['outcome']): LoyaltySettleResult => ({
        orderId,
        customerId: null,
        outcome,
        written: [],
        balance: null,
      });
      if (customerId === null) return empty('NO_CUSTOMER');
      // An erased customer is gone: nothing to settle.
      if (!(await this.lock(trx, locationId, customerId))) return empty('NO_CUSTOMER');

      const writtenIds: string[] = [];
      let earn = await earnOf();
      if (earn !== undefined && earn.customer_id !== customerId)
        throw new LoyaltyError('CONFLICT', 'The order changed while settling; try again');
      let outcome: LoyaltySettleResult['outcome'] = 'ALREADY_EARNED';
      if (earn === undefined) {
        // Only a cancelled order that earned gets here (checked above), and the EARN was
        // read before the lock: it cannot go away (append-only), so this is a changed order.
        if (cancelled)
          throw new LoyaltyError('CONFLICT', 'The order changed while settling; try again');
        outcome = await this.earn(trx, locationId, order, customerId);
        if (outcome === 'EARNED') {
          earn = await earnOf();
          if (earn) writtenIds.push(earn.id);
        }
      }
      if (earn !== undefined) {
        writtenIds.push(
          ...(await this.reverse(trx, locationId, orderId, customerId, earn.points, {
            totalCents: order.total_cents ?? 0,
          })),
        );
        if (cancelled) {
          const id = await this.reverseCancelled(
            trx,
            locationId,
            orderId,
            customerId,
            earn.points,
            {
              totalCents: order.total_cents ?? 0,
            },
          );
          if (id !== null) writtenIds.push(id);
        }
      }
      const account = await this.read(trx, locationId, customerId);
      return {
        orderId,
        customerId,
        outcome,
        written: account.entries.filter((e) => writtenIds.includes(e.id)).reverse(),
        balance: account.balance,
      };
    });
  }

  /** The EARN decision and write, under the customer's lock. */
  private async earn(
    trx: Db,
    locationId: string,
    order: {
      id: string;
      subtotal_cents: number | null;
      discount_cents: number | null;
      total_cents: number | null;
      updated_at: Date;
    },
    customerId: string,
  ): Promise<LoyaltySettleResult['outcome']> {
    const settings = await this.settings(locationId);
    if (!settings.enabled) return 'OFF';
    const completed = await trx
      .selectFrom('order_events')
      .select((eb) => eb.fn.min('occurred_at').as('at'))
      .where('order_id', '=', order.id)
      .where('type', '=', 'OrderCompleted')
      .executeTakeFirst();
    const completedAt = (completed?.at as Date | null | undefined) ?? order.updated_at;
    // Joined when the order completed (consent first, then points) and still a member now
    // (leaving stops earning, also for an order not yet settled).
    if (
      !(await memberAt(trx, locationId, customerId, completedAt)) ||
      !(await memberAt(trx, locationId, customerId))
    )
      return 'NOT_JOINED';
    const base = earningBaseCents(order.subtotal_cents, order.discount_cents);
    const points = earnedPoints(base, settings.pointsPerDollar);
    if (base === null || points === 0) return 'NOTHING_TO_EARN';
    const inserted = await trx
      .insertInto('loyalty_entries')
      .values({
        id: this.ids.next(),
        location_id: locationId,
        customer_id: customerId,
        kind: 'EARN',
        points,
        order_id: order.id,
        refund_id: null,
        reason: null,
        employee_id: null,
        device_id: null,
        base_cents: base,
        points_per_dollar: settings.pointsPerDollar,
        refund_cents: null,
        order_total_cents: order.total_cents,
        request_key: null,
        created_at: this.clock.now(),
      })
      .onConflict((oc) => oc.column('order_id').where('kind', '=', 'EARN').doNothing())
      .returning('id')
      .executeTakeFirst();
    return inserted === undefined ? 'ALREADY_EARNED' : 'EARNED';
  }

  /** One REVERSE per recorded refund not yet reversed, in the order the refunds happened. */
  private async reverse(
    trx: Db,
    locationId: string,
    orderId: string,
    customerId: string,
    earned: number,
    order: { totalCents: number },
  ): Promise<string[]> {
    const refunds = await trx
      .selectFrom('tender_refunds')
      .select(['id', 'amount_cents'])
      .where('location_id', '=', locationId)
      .where('order_id', '=', orderId)
      .orderBy('order_revision')
      .execute();
    if (refunds.length === 0) return [];
    const done = new Map(
      (
        await trx
          .selectFrom('loyalty_entries')
          .select(['refund_id', 'points', 'clamped_points'])
          .where('order_id', '=', orderId)
          .where('kind', '=', 'REVERSE')
          .execute()
      ).map((r) => [r.refund_id, -r.points + r.clamped_points]),
    );
    let balance = await balanceOf(trx, locationId, customerId);
    let refundedCents = 0;
    let alreadyRequested = 0;
    const written: string[] = [];
    for (const refund of refunds) {
      refundedCents += refund.amount_cents;
      const prior = done.get(refund.id);
      if (prior !== undefined) {
        alreadyRequested += prior;
        continue;
      }
      const r = reversalFor({
        earned,
        orderTotalCents: order.totalCents,
        refundedCents,
        alreadyRequested,
        balance,
      });
      alreadyRequested += r.requested;
      // Nothing to take back for this refund (rounding left the customer every point).
      if (r.requested === 0) continue;
      const id = this.ids.next();
      await trx
        .insertInto('loyalty_entries')
        .values({
          id,
          location_id: locationId,
          customer_id: customerId,
          kind: 'REVERSE',
          points: -r.applied,
          order_id: orderId,
          refund_id: refund.id,
          reason: null,
          employee_id: null,
          device_id: null,
          base_cents: null,
          points_per_dollar: null,
          refund_cents: refund.amount_cents,
          order_total_cents: order.totalCents,
          clamped_points: r.clamped,
          request_key: null,
          created_at: this.clock.now(),
        })
        .execute();
      balance -= r.applied;
      written.push(id);
    }
    return written;
  }

  /**
   * Q-81: the REVERSE of an order cancelled after the sale, for everything its EARN gave that
   * refunds did not already take back (applied or clamped), clamped at zero as a refund's
   * reversal is. At most one per order (unique index; a repeat writes nothing). Returns the
   * id written, or null.
   */
  private async reverseCancelled(
    trx: Db,
    locationId: string,
    orderId: string,
    customerId: string,
    earned: number,
    order: { totalCents: number },
  ): Promise<string | null> {
    const prior = await trx
      .selectFrom('loyalty_entries')
      .select(['refund_id', 'points', 'clamped_points'])
      .where('order_id', '=', orderId)
      .where('kind', '=', 'REVERSE')
      .execute();
    if (prior.some((r) => r.refund_id === null)) return null;
    const r = reversalFor({
      earned,
      orderTotalCents: order.totalCents,
      // The whole order is given back.
      refundedCents: order.totalCents,
      alreadyRequested: prior.reduce((n, x) => n - x.points + x.clamped_points, 0),
      balance: await balanceOf(trx, locationId, customerId),
    });
    if (r.requested === 0) return null;
    const id = this.ids.next();
    const inserted = await trx
      .insertInto('loyalty_entries')
      .values({
        id,
        location_id: locationId,
        customer_id: customerId,
        kind: 'REVERSE',
        points: -r.applied,
        order_id: orderId,
        refund_id: null,
        reason: ORDER_CANCELLED,
        employee_id: null,
        device_id: null,
        base_cents: null,
        points_per_dollar: null,
        refund_cents: null,
        order_total_cents: order.totalCents,
        clamped_points: r.clamped,
        request_key: null,
        created_at: this.clock.now(),
      })
      .onConflict((oc) =>
        oc
          .column('order_id')
          .where('kind', '=', 'REVERSE')
          .where('refund_id', 'is', null)
          .doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    return inserted === undefined ? null : id;
  }

  /**
   * Settle every order completed, or refunded, since `since` that may need it: orders with a
   * customer that completed in the window, and orders with an EARN that had a refund
   * recorded in the window. Safe to run often and from two hubs at once. With loyalty off,
   * only refunds are looked at (nothing can be earned). `batch` is the page size (tests).
   */
  async sweep(
    locationId: string,
    since: Date,
    options: { batch?: number } = {},
  ): Promise<LoyaltySweepResult> {
    const batch = options.batch ?? SWEEP_BATCH;
    const settings = await this.settings(locationId);
    const result: LoyaltySweepResult = { orders: 0, earned: 0, reversed: 0 };
    const seen = new Set<string>();
    const settleAll = async (ids: readonly string[]) => {
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        result.orders += 1;
        try {
          const settled = await this.settle(locationId, id);
          result.earned += settled.written.filter((e) => e.kind === 'EARN').length;
          result.reversed += settled.written.filter((e) => e.kind === 'REVERSE').length;
        } catch (error) {
          // One order that cannot be settled now (changed meanwhile) must not stop the
          // rest; the next sweep tries it again.
          if (!(error instanceof LoyaltyError)) throw error;
        }
      }
    };

    // Pages are walked by id (a cursor), not "the oldest N", so rows that settle to
    // nothing can never fill every page and starve the newer ones behind them.
    if (settings.enabled) {
      let after: string | null = null;
      for (;;) {
        let query = this.db
          .selectFrom('order_events as e')
          .innerJoin('orders as o', 'o.id', 'e.order_id')
          .select(['e.id as cursor', 'o.id'])
          .where('o.location_id', '=', locationId)
          .where('o.fulfillment_status', '=', 'COMPLETED')
          .where('o.customer_id', 'is not', null)
          .where('e.type', '=', 'OrderCompleted')
          .where('e.occurred_at', '>=', since)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('loyalty_entries as l')
                  .select('l.id')
                  .whereRef('l.order_id', '=', 'o.id')
                  .where('l.kind', '=', 'EARN'),
              ),
            ),
          )
          // Skip what settle() would only answer NOT_JOINED or NOTHING_TO_EARN: a member
          // now and when it completed (latest answer by seq, as memberAt reads it), and at
          // least $1 after discounts (earnedPoints floors to whole dollars at >= 1 a dollar).
          .where(
            sql<boolean>`(SELECT m.action FROM loyalty_memberships m
              WHERE m.location_id = o.location_id AND m.customer_id = o.customer_id
              ORDER BY m.seq DESC LIMIT 1) = 'JOIN'`,
          )
          .where(
            sql<boolean>`(SELECT m.action FROM loyalty_memberships m
              WHERE m.location_id = o.location_id AND m.customer_id = o.customer_id
                AND m.recorded_at <= e.occurred_at
              ORDER BY m.seq DESC LIMIT 1) = 'JOIN'`,
          )
          .where(sql<boolean>`o.subtotal_cents - coalesce(o.discount_cents, 0) >= 100`);
        if (after !== null) query = query.where('e.id', '>', after);
        const page = await query.orderBy('e.id').limit(batch).execute();
        await settleAll(page.map((r) => r.id));
        const last = page.at(-1);
        if (page.length < batch || last === undefined) break;
        after = last.cursor;
      }
    }

    // Q-81: orders cancelled after the sale in the window that earned and have no
    // cancellation REVERSE yet (also with loyalty off: those points are always taken back).
    {
      let after: string | null = null;
      for (;;) {
        let query = this.db
          .selectFrom('order_events as e')
          .innerJoin('orders as o', 'o.id', 'e.order_id')
          .select(['e.id as cursor', 'o.id'])
          .where('o.location_id', '=', locationId)
          .where('o.fulfillment_status', '=', 'CANCELLED')
          .where('e.type', '=', 'OrderCancelledAfterSale')
          .where('e.occurred_at', '>=', since)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('loyalty_entries as l')
                .select('l.id')
                .whereRef('l.order_id', '=', 'o.id')
                .where('l.kind', '=', 'EARN'),
            ),
          )
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('loyalty_entries as l')
                  .select('l.id')
                  .whereRef('l.order_id', '=', 'o.id')
                  .where('l.kind', '=', 'REVERSE')
                  .where('l.refund_id', 'is', null),
              ),
            ),
          );
        if (after !== null) query = query.where('e.id', '>', after);
        const page = await query.orderBy('e.id').limit(batch).execute();
        await settleAll(page.map((r) => r.id));
        const last = page.at(-1);
        if (page.length < batch || last === undefined) break;
        after = last.cursor;
      }
    }

    // A refund that takes nothing back (the points were already gone) gets no REVERSE and
    // is seen again on every sweep: the cursor walks past it.
    let after: string | null = null;
    for (;;) {
      let query = this.db
        .selectFrom('tender_refunds as r')
        .select(['r.id as cursor', 'r.order_id as id'])
        .where('r.location_id', '=', locationId)
        .where('r.recorded_at', '>=', since)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('loyalty_entries as l')
              .select('l.id')
              .whereRef('l.order_id', '=', 'r.order_id')
              .where('l.kind', '=', 'EARN'),
          ),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('loyalty_entries as l')
                .select('l.id')
                .whereRef('l.refund_id', '=', 'r.id')
                .where('l.kind', '=', 'REVERSE'),
            ),
          ),
        );
      if (after !== null) query = query.where('r.id', '>', after);
      const page = await query.orderBy('r.id').limit(batch).execute();
      await settleAll(page.map((r) => r.id));
      const last = page.at(-1);
      if (page.length < batch || last === undefined) break;
      after = last.cursor;
    }
    return result;
  }
}
