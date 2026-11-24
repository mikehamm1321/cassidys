import { sql } from 'kysely';
import {
  CUSTOMER_CREDIT_ENTRIES_LIMIT,
  GrantCustomerCreditRequestSchema,
  RemoveCustomerCreditRequestSchema,
  type CustomerCreditChange,
  type CustomerCreditEntry,
  type CustomerCreditsExport,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * ADR-0019 customer credits: the ledger's own side. Giving (GRANT) and taking back (REMOVE)
 * with a manager's approval, reading a customer's credit, and the privacy export and erasure.
 * How an order spends credit (USE, RETURN) lives with the orders, not here.
 *
 * Every write for one customer first locks the customer row (FOR NO KEY UPDATE, as the table's
 * own trigger does), so the balance read before a removal is still true when the row is
 * written. The database adds the last word: no balance below zero, one row per request key
 * and per approval, nothing ever updated, nothing deleted outside that customer's erasure.
 *
 * The audit log gets amounts and ids, never the reason text: a typed reason can hold personal
 * details, and the audit log outlives a customer's erasure while the entry does not.
 */

/** The permission a grant or removal approval must be for. */
export const CUSTOMER_CREDIT_PERMISSION = 'CUSTOMER_CREDIT';

export type CustomerCreditErrorKind =
  | 'CUSTOMER_NOT_FOUND'
  /** The named order is not one of this customer's at this location (or does not exist). */
  | 'ORDER_NOT_FOUND'
  /** No usable approval: wrong, other permission or session or change, spent or expired. */
  | 'APPROVAL_SPENT'
  /** A removal of more than the file holds; `balanceCents` says what is there. */
  | 'SHORT'
  /** The request key was already used for a different change. */
  | 'KEY_REUSED';

export class CustomerCreditError extends Error {
  constructor(
    readonly kind: CustomerCreditErrorKind,
    message: string,
    readonly balanceCents?: number,
  ) {
    super(message);
  }
}

/** Who asked: the person signed in, at which terminal, in which session. */
export interface CustomerCreditActor {
  employeeId: string;
  deviceId: string;
  sessionId: string;
  requestId?: string | null;
}

/** The manager's approval (POST /v1/auth/override) and the change it must be bound to. */
export interface CustomerCreditApproval {
  overrideId: string;
  challenge: string;
}

export interface CustomerCreditWrite {
  actor: CustomerCreditActor;
  approval: CustomerCreditApproval;
  /** From the Idempotency-Key (claimedRequestKey): one row per key. */
  requestKey: string;
}

export interface CustomerCreditWriteResult {
  change: CustomerCreditChange;
  /** False when this request key had already written its entry (a repeat). */
  created: boolean;
}

/** A customer's credit without the hub's limit (the route adds `maxGrantCents`). */
export interface CustomerCreditsRead {
  customerId: string;
  balanceCents: number;
  entries: CustomerCreditEntry[];
}

/** Whole cents from PostgreSQL (`bigint` may arrive as a string): never a float, never lost. */
function cents(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError('Customer credit cents are not whole cents');
  return n;
}

/**
 * The table's own refusal of a balance below zero (`check_violation` from its trigger) is the
 * same answer as the store's check: SHORT with the balance read under the customer's lock.
 * Anything else is passed on as it is.
 */
export function customerCreditWriteError(error: unknown, balanceCents: number): unknown {
  if ((error as { code?: unknown } | null)?.code === '23514')
    return new CustomerCreditError(
      'SHORT',
      'The customer does not have that much credit',
      balanceCents,
    );
  return error;
}

async function balanceOf(db: Db, locationId: string, customerId: string): Promise<number> {
  const row = await db
    .selectFrom('customer_credit_entries')
    .select(sql<string | number>`COALESCE(sum(cents), 0)`.as('balance'))
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .executeTakeFirstOrThrow();
  return cents(row.balance);
}

interface EntryRow {
  id: string;
  kind: 'GRANT' | 'REMOVE' | 'USE' | 'RETURN';
  cents: number | string;
  order_id: string | null;
  display_number: number | null;
  reason: string | null;
  employee_id: string | null;
  approved_by_employee_id: string | null;
  entered_name: string | null;
  approved_name: string | null;
  created_at: Date;
}

/** A customer's entries, newest first (by insert order), with order numbers and staff names. */
async function entryRows(
  db: Db,
  locationId: string,
  customerId: string,
  limit?: number,
): Promise<EntryRow[]> {
  let query = db
    .selectFrom('customer_credit_entries as c')
    .leftJoin('orders as o', (j) =>
      j.onRef('o.location_id', '=', 'c.location_id').onRef('o.id', '=', 'c.order_id'),
    )
    .leftJoin('employees as entered', 'entered.id', 'c.employee_id')
    .leftJoin('employees as approver', 'approver.id', 'c.approved_by_employee_id')
    .select([
      'c.id',
      'c.kind',
      'c.cents',
      'c.order_id',
      'o.display_number',
      'c.reason',
      'c.employee_id',
      'c.approved_by_employee_id',
      'entered.display_name as entered_name',
      'approver.display_name as approved_name',
      'c.created_at',
    ])
    .where('c.location_id', '=', locationId)
    .where('c.customer_id', '=', customerId)
    .orderBy('c.seq', 'desc');
  if (limit !== undefined) query = query.limit(limit);
  return query.execute();
}

const staffName = (id: string | null, name: string | null) =>
  id === null || name === null ? null : { id, displayName: name };

function toEntry(r: EntryRow): CustomerCreditEntry {
  return {
    id: r.id,
    kind: r.kind,
    cents: cents(r.cents),
    orderId: r.order_id,
    orderNumber: r.display_number,
    reason: r.reason,
    enteredBy: staffName(r.employee_id, r.entered_name),
    approvedBy: staffName(r.approved_by_employee_id, r.approved_name),
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * The credit part of a customer's data export (privacy store, its snapshot): every entry with
 * its reason; staff as ids, as the loyalty export shows them.
 */
export async function customerCreditsExportFor(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<CustomerCreditsExport> {
  const rows = await entryRows(db, locationId, customerId);
  return {
    balanceCents: await balanceOf(db, locationId, customerId),
    entries: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      cents: cents(r.cents),
      orderId: r.order_id,
      orderNumber: r.display_number,
      reason: r.reason,
      employeeId: r.employee_id,
      approvedByEmployeeId: r.approved_by_employee_id,
      at: r.created_at.toISOString(),
    })),
  };
}

/**
 * Erasure (privacy store, inside its transaction, before the customer row goes): every credit
 * entry of the customer, whatever its kind. The table's trigger lets a DELETE through only
 * while `cassidys.privacy_erasure` names this very customer, for this transaction only.
 */
export async function eraseCustomerCreditsFor(
  db: Db,
  locationId: string,
  customerId: string,
): Promise<void> {
  await sql`SELECT set_config('cassidys.privacy_erasure', ${customerId}, true)`.execute(db);
  await db
    .deleteFrom('customer_credit_entries')
    .where('location_id', '=', locationId)
    .where('customer_id', '=', customerId)
    .execute();
  await sql`SELECT set_config('cassidys.privacy_erasure', '', true)`.execute(db);
}

type Change =
  | {
      action: 'GRANT';
      cents: number;
      reason: string;
      orderId: string | null;
      /** Above the hub's usual limit, approved knowingly (the audit row says so). */
      overLimit: boolean;
    }
  | { action: 'REMOVE'; cents: number; reason: string; orderId: null; overLimit: false };

export class CustomerCreditStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly ids: IdGen,
  ) {}

  /** Balance and the newest entries; undefined when there is no such customer here. */
  async read(locationId: string, customerId: string): Promise<CustomerCreditsRead | undefined> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        if (!(await this.exists(trx, locationId, customerId))) return undefined;
        return {
          customerId,
          balanceCents: await balanceOf(trx, locationId, customerId),
          entries: (
            await entryRows(trx, locationId, customerId, CUSTOMER_CREDIT_ENTRIES_LIMIT)
          ).map(toEntry),
        };
      });
  }

  /**
   * The checks a grant or removal will meet that need no approval, for the hub to answer
   * before asking a manager for a PIN: the customer, the order, the balance. A courtesy:
   * `grant` and `remove` make them again under the customer's lock.
   */
  async check(
    locationId: string,
    customerId: string,
    change: { action: 'GRANT' | 'REMOVE'; cents: number; orderId?: string | null },
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      if (!(await this.exists(trx, locationId, customerId)))
        throw new CustomerCreditError('CUSTOMER_NOT_FOUND', 'Customer not found');
      if (change.action === 'GRANT' && change.orderId !== undefined && change.orderId !== null)
        await this.assertOrderOf(trx, locationId, customerId, change.orderId);
      if (change.action === 'REMOVE')
        await this.assertEnough(trx, locationId, customerId, change.cents);
    });
  }

  /**
   * A manager gives credit, with a reason (and the order it makes good, if any). `overLimit`:
   * the amount is above the hub's usual limit and the approval was given knowing it (the
   * owner, 2026-11-24: "limit $100 or custom with manager code approval"); the route decides
   * it and binds it into the challenge, this records it on the audit row.
   */
  async grant(
    locationId: string,
    customerId: string,
    input: {
      cents: number;
      reason: string;
      orderId?: string | undefined;
      overLimit?: boolean | undefined;
    },
    write: CustomerCreditWrite,
  ): Promise<CustomerCreditWriteResult> {
    const body = GrantCustomerCreditRequestSchema.parse({
      cents: input.cents,
      reason: input.reason,
      ...(input.orderId === undefined ? {} : { orderId: input.orderId }),
    });
    return this.write(
      locationId,
      customerId,
      {
        action: 'GRANT',
        cents: body.cents,
        reason: body.reason,
        orderId: body.orderId ?? null,
        overLimit: input.overLimit === true,
      },
      write,
    );
  }

  /** A manager takes credit back off the file, with a reason; never more than is there. */
  async remove(
    locationId: string,
    customerId: string,
    input: { cents: number; reason: string },
    write: CustomerCreditWrite,
  ): Promise<CustomerCreditWriteResult> {
    const body = RemoveCustomerCreditRequestSchema.parse({
      cents: input.cents,
      reason: input.reason,
    });
    return this.write(
      locationId,
      customerId,
      { action: 'REMOVE', cents: body.cents, reason: body.reason, orderId: null, overLimit: false },
      write,
    );
  }

  private async exists(db: Db, locationId: string, customerId: string): Promise<boolean> {
    const row = await db
      .selectFrom('customers')
      .select('id')
      .where('location_id', '=', locationId)
      .where('id', '=', customerId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** Lock the customer for this transaction; false when there is no such customer here. */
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

  private async assertOrderOf(
    db: Db,
    locationId: string,
    customerId: string,
    orderId: string,
  ): Promise<void> {
    const order = await db
      .selectFrom('orders')
      .select('id')
      .where('location_id', '=', locationId)
      .where('id', '=', orderId)
      .where('customer_id', '=', customerId)
      .executeTakeFirst();
    if (!order)
      throw new CustomerCreditError('ORDER_NOT_FOUND', 'That order is not one of this customer’s');
  }

  private async assertEnough(
    db: Db,
    locationId: string,
    customerId: string,
    wanted: number,
  ): Promise<number> {
    const balance = await balanceOf(db, locationId, customerId);
    if (wanted > balance)
      throw new CustomerCreditError(
        'SHORT',
        'The customer does not have that much credit',
        balance,
      );
    return balance;
  }

  private async write(
    locationId: string,
    customerId: string,
    change: Change,
    write: CustomerCreditWrite,
  ): Promise<CustomerCreditWriteResult> {
    const { actor, approval, requestKey } = write;
    return this.db.transaction().execute(async (trx) => {
      if (!(await this.lock(trx, locationId, customerId)))
        throw new CustomerCreditError('CUSTOMER_NOT_FOUND', 'Customer not found');
      const grant = change.action === 'GRANT';
      const signed = grant ? change.cents : -change.cents;

      // A repeat of a request already written: nothing new, the first answer.
      const prior = await trx
        .selectFrom('customer_credit_entries')
        .select(['id', 'customer_id', 'kind', 'cents', 'reason', 'order_id', 'seq'])
        .where('location_id', '=', locationId)
        .where('request_key', '=', requestKey)
        .executeTakeFirst();
      if (prior) {
        if (
          prior.customer_id !== customerId ||
          prior.kind !== change.action ||
          cents(prior.cents) !== signed ||
          prior.reason !== change.reason ||
          prior.order_id !== change.orderId
        )
          throw new CustomerCreditError(
            'KEY_REUSED',
            'This request was already used for a different change',
          );
        const then = await trx
          .selectFrom('customer_credit_entries')
          .select(sql<string | number>`COALESCE(sum(cents), 0)`.as('balance'))
          .where('location_id', '=', locationId)
          .where('customer_id', '=', customerId)
          .where('seq', '<=', prior.seq)
          .executeTakeFirstOrThrow();
        return { change: { entryId: prior.id, balanceCents: cents(then.balance) }, created: false };
      }

      if (change.orderId !== null)
        await this.assertOrderOf(trx, locationId, customerId, change.orderId);
      const balance =
        change.action === 'REMOVE'
          ? await this.assertEnough(trx, locationId, customerId, change.cents)
          : await balanceOf(trx, locationId, customerId);

      // Spend the approval with the entry: this location's, CUSTOMER_CREDIT, asked for by this
      // very session for this very change, not spent, not expired. No row: refused.
      const now = this.clock.now();
      const used = await trx
        .updateTable('manager_overrides')
        .set({ consumed_at: now })
        .where('id', '=', approval.overrideId)
        .where('location_id', '=', locationId)
        .where('permission', '=', CUSTOMER_CREDIT_PERMISSION)
        .where('requested_by_session_id', '=', actor.sessionId)
        .where('challenge', '=', approval.challenge)
        .where('consumed_at', 'is', null)
        .where('expires_at', '>', now)
        .returning('approved_by_employee_id')
        .executeTakeFirst();
      if (used === undefined)
        throw new CustomerCreditError(
          'APPROVAL_SPENT',
          'The manager approval was used, has expired or is for something else; ask again',
        );
      const approvedBy = used.approved_by_employee_id;

      const id = this.ids.next();
      try {
        await trx
          .insertInto('customer_credit_entries')
          .values({
            id,
            location_id: locationId,
            customer_id: customerId,
            kind: change.action,
            cents: signed,
            order_id: change.orderId,
            reason: change.reason,
            employee_id: actor.employeeId,
            approved_by_employee_id: approvedBy,
            override_id: approval.overrideId,
            device_id: actor.deviceId,
            request_key: requestKey,
            created_at: now,
          })
          .execute();
      } catch (error) {
        throw customerCreditWriteError(error, balance);
      }
      const balanceAfter = balance + signed;
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: approvedBy,
          device_id: actor.deviceId,
          action: 'MANAGER_OVERRIDE_USED',
          target_type: 'customer',
          target_id: customerId,
          reason: null,
          details: JSON.stringify({
            overrideId: approval.overrideId,
            permission: CUSTOMER_CREDIT_PERMISSION,
            entryId: id,
          }),
          request_id: actor.requestId ?? null,
        })
        .execute();
      // Amounts, ids and who; never the reason text, the name or the phone.
      await trx
        .insertInto('audit_logs')
        .values({
          id: this.ids.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: grant ? 'CUSTOMER_CREDIT_GRANTED' : 'CUSTOMER_CREDIT_REMOVED',
          target_type: 'customer',
          target_id: customerId,
          reason: null,
          details: JSON.stringify({
            entryId: id,
            cents: change.cents,
            balanceAfterCents: balanceAfter,
            ...(grant ? { orderId: change.orderId } : {}),
            ...(change.overLimit ? { overLimit: true } : {}),
            approvedByEmployeeId: approvedBy,
            overrideId: approval.overrideId,
          }),
          request_id: actor.requestId ?? null,
        })
        .execute();
      return { change: { entryId: id, balanceCents: balanceAfter }, created: true };
    });
  }
}
