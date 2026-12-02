import { createHash } from 'node:crypto';
import { sql, type Updateable } from 'kysely';
import {
  CUSTOMER_MESSAGE_EXPIRY_MS,
  CUSTOMER_MESSAGES_SETTINGS_KEY,
  CustomerMessageSettingsSchema,
  DEFAULT_CUSTOMER_MESSAGE_SETTINGS,
  type CustomerMessageKind,
  type CustomerMessageSettings,
  type CustomerMessageStatus,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Executor } from '../outbox/queue';
import type { Database } from '../schema';

/**
 * M8-T07 the order-text queue (`customer_messages`). Shaped like the outbox: rows are claimed
 * with `FOR UPDATE SKIP LOCKED`; every mark is fenced on the claim (holder and attempt), so a
 * sender that lost its claim changes nothing. Unlike the outbox a text is sent at most once:
 * a claim older than `lockTimeoutMs` is never claimed again but FAILED as `OUTCOME_UNKNOWN`.
 */

/** A try whose outcome nobody knows (the sender crashed or gave up): never sent again. */
const OUTCOME_UNKNOWN = 'OUTCOME_UNKNOWN';

/** The switch in `locations.settings.customerMessages`; missing or unreadable is off. */
export async function readCustomerMessageSettings(
  executor: Executor,
  locationId: string,
): Promise<CustomerMessageSettings> {
  const row = await executor
    .selectFrom('locations')
    .select('settings')
    .where('id', '=', locationId)
    .executeTakeFirst();
  const parsed = CustomerMessageSettingsSchema.safeParse(
    row?.settings[CUSTOMER_MESSAGES_SETTINGS_KEY],
  );
  return parsed.success ? parsed.data : { ...DEFAULT_CUSTOMER_MESSAGE_SETTINGS };
}

export interface NewCustomerMessage {
  id: string;
  locationId: string;
  orderId: string;
  kind: CustomerMessageKind;
  phone: string;
  body: string;
  now: Date;
}

/** One row a sender holds: what to send and the claim its marks are fenced on. */
export interface ClaimedCustomerMessage {
  id: string;
  locationId: string;
  orderId: string;
  kind: CustomerMessageKind;
  phone: string;
  body: string;
  /** Tries including this one. */
  attempts: number;
  expiresAt: Date;
  workerId: string;
}

export interface CustomerMessageRow {
  id: string;
  orderId: string;
  kind: CustomerMessageKind;
  phone: string | null;
  body: string | null;
  status: CustomerMessageStatus;
  attempts: number;
  nextTryAt: Date;
  queuedAt: Date;
  expiresAt: Date;
  sentAt: Date | null;
  providerMessageId: string | null;
  errorCode: string | null;
}

export type FailOutcome = 'RETRY' | 'FAILED' | 'EXPIRED' | 'LOST';

export class CustomerMessageStore {
  constructor(private readonly db: Db) {}

  /**
   * Insert the row unless this order already has this kind of message (the unique key, so two
   * enqueues at once leave one row). Pass the caller's transaction to commit with its write.
   */
  static async insert(
    executor: Executor,
    input: NewCustomerMessage,
  ): Promise<{ id: string; created: boolean }> {
    const inserted = await executor
      .insertInto('customer_messages')
      .values({
        id: input.id,
        location_id: input.locationId,
        order_id: input.orderId,
        kind: input.kind,
        phone: input.phone,
        body: input.body,
        opt_in: true,
        status: 'QUEUED',
        attempts: 0,
        next_try_at: input.now,
        queued_at: input.now,
        expires_at: new Date(input.now.getTime() + CUSTOMER_MESSAGE_EXPIRY_MS),
        locked_by: null,
        locked_at: null,
        sent_at: null,
        provider_message_id: null,
        error_code: null,
        updated_at: input.now,
      })
      .onConflict((oc) => oc.columns(['order_id', 'kind']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) return { id: inserted.id, created: true };
    const existing = await executor
      .selectFrom('customer_messages')
      .select('id')
      .where('order_id', '=', input.orderId)
      .where('kind', '=', input.kind)
      .executeTakeFirstOrThrow();
    return { id: existing.id, created: false };
  }

  /**
   * `insert`, but never more than `limit` rows to one number at one location queued within
   * the last `windowMs` (sliding; every row counts, sent or not). Null: over the limit,
   * nothing written. A repeat for this order and kind answers its existing row first.
   * Count and insert run under a per-number advisory lock in one transaction (the caller's,
   * when it passes one), so enqueues at once can never pass the limit together.
   */
  static async insertWithinLimit(
    executor: Executor,
    input: NewCustomerMessage,
    rule: { limit: number; windowMs: number },
  ): Promise<{ id: string; created: boolean } | null> {
    const run = async (trx: Executor) => {
      // The number is hashed first: the lock key never carries it, even into a lock-wait log.
      const key = createHash('sha256')
        .update(`customer-messages:${input.locationId}:${input.phone}`)
        .digest('hex');
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
      const existing = await trx
        .selectFrom('customer_messages')
        .select('id')
        .where('order_id', '=', input.orderId)
        .where('kind', '=', input.kind)
        .executeTakeFirst();
      if (existing !== undefined) return { id: existing.id, created: false };
      const since = new Date(input.now.getTime() - rule.windowMs);
      const recent = await trx
        .selectFrom('customer_messages')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('location_id', '=', input.locationId)
        .where('phone', '=', input.phone)
        .where('queued_at', '>', since)
        .executeTakeFirstOrThrow();
      if (recent.n >= rule.limit) return null;
      return CustomerMessageStore.insert(trx, input);
    };
    return executor.isTransaction ? run(executor) : executor.transaction().execute(run);
  }

  async get(id: string): Promise<CustomerMessageRow | undefined> {
    const r = await this.db
      .selectFrom('customer_messages')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    return r === undefined
      ? undefined
      : {
          id: r.id,
          orderId: r.order_id,
          kind: r.kind,
          phone: r.phone,
          body: r.body,
          status: r.status,
          attempts: r.attempts,
          nextTryAt: r.next_try_at,
          queuedAt: r.queued_at,
          expiresAt: r.expires_at,
          sentAt: r.sent_at,
          providerMessageId: r.provider_message_id,
          errorCode: r.error_code,
        };
  }

  /**
   * Rows a sender has held longer than `lockTimeoutMs` (it crashed, or hung, between the
   * send and the mark) become FAILED with `OUTCOME_UNKNOWN`. At most once (lead's decision,
   * 2026-11-11): nobody knows whether the provider took the text, and the provider has no
   * confirmed guard against a repeat, so it is never sent again. Returns how many.
   */
  async failStale(now: Date, lockTimeoutMs: number, executor: Executor = this.db): Promise<number> {
    const staleBefore = new Date(now.getTime() - lockTimeoutMs);
    const r = await executor
      .updateTable('customer_messages')
      .set({
        status: 'FAILED',
        error_code: OUTCOME_UNKNOWN,
        next_try_at: now,
        locked_by: null,
        locked_at: null,
        updated_at: now,
      })
      .where('status', '=', 'SENDING')
      .where('locked_at', '<', staleBefore)
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  }

  /**
   * Claim up to `batchSize` rows queued and due now; never a row past its expiry, and never
   * a row already tried whose outcome is unknown (`failStale` runs first, in the same
   * transaction, so a crashed sender's row is dropped rather than sent again).
   */
  async claimDue(options: {
    workerId: string;
    now: Date;
    batchSize: number;
    lockTimeoutMs: number;
  }): Promise<ClaimedCustomerMessage[]> {
    const { workerId, now, batchSize, lockTimeoutMs } = options;
    return this.db.transaction().execute(async (trx) => {
      await this.failStale(now, lockTimeoutMs, trx);
      const due = await trx
        .selectFrom('customer_messages')
        .select('id')
        .where('expires_at', '>', now)
        .where('status', '=', 'QUEUED')
        .where('next_try_at', '<=', now)
        .orderBy('next_try_at')
        .orderBy('id')
        .limit(batchSize)
        .forUpdate()
        .skipLocked()
        .execute();
      if (due.length === 0) return [];
      const rows = await trx
        .updateTable('customer_messages')
        .set({
          status: 'SENDING',
          attempts: sql<number>`attempts + 1`,
          locked_by: workerId,
          locked_at: now,
          updated_at: now,
        })
        .where(
          'id',
          'in',
          due.map((d) => d.id),
        )
        .returning([
          'id',
          'location_id',
          'order_id',
          'kind',
          'phone',
          'body',
          'attempts',
          'expires_at',
        ])
        .execute();
      return rows
        .filter((r) => r.phone !== null && r.body !== null)
        .map((r) => ({
          id: r.id,
          locationId: r.location_id,
          orderId: r.order_id,
          kind: r.kind,
          phone: r.phone ?? '',
          body: r.body ?? '',
          attempts: r.attempts,
          expiresAt: r.expires_at,
          workerId,
        }));
    });
  }

  /** The provider took it. False: this claim was lost (another sender has it, or erased). */
  async markSent(
    claim: ClaimedCustomerMessage,
    result: { now: Date; providerMessageId: string | null },
  ): Promise<boolean> {
    const r = await this.fenced(claim, {
      status: 'SENT',
      sent_at: result.now,
      provider_message_id: result.providerMessageId,
      error_code: null,
      locked_by: null,
      locked_at: null,
      updated_at: result.now,
    });
    return r > 0;
  }

  /**
   * A try that did not go through: try again after `retryDelayMs`, or FAILED for good, or
   * EXPIRED when the next try would land after the 15 minutes.
   */
  async markFailed(
    claim: ClaimedCustomerMessage,
    result: { now: Date; code: string; retryable: boolean; retryDelayMs: number },
  ): Promise<FailOutcome> {
    const next = new Date(result.now.getTime() + result.retryDelayMs);
    const outcome: Exclude<FailOutcome, 'LOST'> = !result.retryable
      ? 'FAILED'
      : next >= claim.expiresAt
        ? 'EXPIRED'
        : 'RETRY';
    const n = await this.fenced(claim, {
      status: outcome === 'RETRY' ? 'QUEUED' : outcome,
      next_try_at: outcome === 'RETRY' ? next : result.now,
      error_code: result.code,
      locked_by: null,
      locked_at: null,
      updated_at: result.now,
    });
    return n > 0 ? outcome : 'LOST';
  }

  /**
   * Queued rows past their 15 minutes become EXPIRED. Returns how many. A row a crashed
   * sender left SENDING is not expired: it was tried, so it is FAILED by `failStale`, which
   * runs first here, whatever its expiry.
   */
  async expireDue(now: Date, lockTimeoutMs: number): Promise<number> {
    await this.failStale(now, lockTimeoutMs);
    const r = await this.db
      .updateTable('customer_messages')
      .set({ status: 'EXPIRED', locked_by: null, locked_at: null, updated_at: now })
      .where('expires_at', '<=', now)
      .where('status', '=', 'QUEUED')
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  }

  private async fenced(
    claim: ClaimedCustomerMessage,
    set: Updateable<Database['customer_messages']>,
  ): Promise<number> {
    const r = await this.db
      .updateTable('customer_messages')
      .set(set)
      .where('id', '=', claim.id)
      .where('status', '=', 'SENDING')
      .where('locked_by', '=', claim.workerId)
      .where('attempts', '=', claim.attempts)
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  }
}
