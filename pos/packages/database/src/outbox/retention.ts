import { sql, type QueryResult, type RawBuilder } from 'kysely';
import type { Clock } from '@cassidys/domain';
import type { Db } from '../db';

/**
 * Outbox retention (quality review 2026-11-15, backlog 4). `outbox_events` only grew: every
 * screen update, timed send, paper release and text leaves a published row behind for good.
 *
 * Switched off unless the owner sets OUTBOX_RETENTION_DAYS (H-DATA: it deletes rows on the
 * live shop). When on, a row is deleted only if every reader of the table can do without it.
 * The readers and what they need (packages and apps, grepped 2026-11-15):
 * - OutboxQueue.claimBatch, OutboxQueue.stats, the health route, the monitor's waiting count,
 *   the restore step and the open-orders list's failed paper jobs: unpublished rows only.
 * - The monitor and OutboxQueue.stats: dead rows (kept: they are evidence staff handle).
 * - The open-orders list's timed sends and OrderStore.reconcileScheduled: published
 *   `order.fire_due` rows of orders still ACCEPTED. Deleting one would blank the order's
 *   "Sends to kitchen at" and make reconcile queue the kitchen send a second time. Kept for
 *   any order not finished (COMPLETED or CANCELLED: neither can go back), for all three order
 *   job types, which is wider than the readers need today.
 * - The business-day close guard reads its own `business-day.closed` row in the transaction
 *   that inserts it: never an old row.
 */

/** The order jobs the open-orders list and reconcile look up by `payload->>'orderId'`. */
export const ORDER_JOB_EVENT_TYPES = ['order.fire_due', 'order.paper_due', 'order.advance_due'];
/** Fulfillment states an order never leaves; their jobs are no longer read. */
export const FINISHED_ORDER_STATUSES = ['COMPLETED', 'CANCELLED'];
/** The shortest period the owner may choose: a week of history for anyone looking into a fault. */
export const OUTBOX_RETENTION_MIN_DAYS = 7;
export const OUTBOX_RETENTION_BATCH = 1000;
/** A run stops starting batches after this long; the next run carries on. */
export const OUTBOX_RETENTION_BUDGET_MS = 10_000;

export interface OutboxRetentionRow {
  publishedAt: Date | null;
  deadAt: Date | null;
  createdAt: Date;
  eventType: string;
  /** `payload->>'orderId'`, if the payload names one. */
  orderId: string | null;
}

/**
 * The rule, as one pure decision (the statement below says the same in SQL; the tests check
 * the two agree). `openOrderIds`: ids, lower case, of orders not COMPLETED or CANCELLED.
 */
export function outboxRowDeletable(
  row: OutboxRetentionRow,
  context: { cutoff: Date; openOrderIds: ReadonlySet<string> },
): boolean {
  if (row.deadAt !== null) return false;
  if (row.publishedAt === null) return false;
  if (row.publishedAt.getTime() >= context.cutoff.getTime()) return false;
  if (row.createdAt.getTime() >= context.cutoff.getTime()) return false;
  if (
    ORDER_JOB_EVENT_TYPES.includes(row.eventType) &&
    row.orderId !== null &&
    context.openOrderIds.has(row.orderId.toLowerCase())
  )
    return false;
  return true;
}

/** Days from the setting: 0 or unset is off; 1 to 6 is refused (the config refuses it too). */
export function outboxRetentionCutoff(now: Date, days: number | undefined): Date | null {
  if (days === undefined || days === 0) return null;
  if (!Number.isInteger(days) || days < OUTBOX_RETENTION_MIN_DAYS)
    throw new RangeError(
      `OUTBOX_RETENTION_DAYS must be 0 (off) or at least ${String(OUTBOX_RETENTION_MIN_DAYS)}`,
    );
  return new Date(now.getTime() - days * 86_400_000);
}

export interface OutboxRetentionOptions {
  clock: Clock;
  /** OUTBOX_RETENTION_DAYS. Unset or 0: off, nothing is read or deleted. */
  retentionDays: number | undefined;
  /** Rows looked at per batch (each batch is one short statement). */
  batchSize?: number;
  /** No new batch starts after this long. */
  budgetMs?: number;
  /** Called after each batch (tests check each stays within its bound). */
  onBatch?: (batch: { scanned: number; deleted: number }) => void;
}

export interface OutboxRetentionResult {
  on: boolean;
  batches: number;
  scanned: number;
  deleted: number;
  /** False when the time budget ran out first; the next run carries on. */
  finished: boolean;
}

interface BatchRow {
  scanned: number;
  deleted: number;
  last: string | null;
}

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/**
 * Delete old published rows in batches. Walks the table by primary key, `batchSize` rows at a
 * time; each batch is one statement in its own transaction, so it holds its row locks for
 * milliseconds and never blocks the queue (published rows are never claimed). Safe to run twice
 * or from two hub processes at once: a second delete of the same row deletes nothing.
 */
export async function pruneOutbox(
  db: Db,
  options: OutboxRetentionOptions,
): Promise<OutboxRetentionResult> {
  const started = options.clock.now();
  const cutoff = outboxRetentionCutoff(started, options.retentionDays);
  const result: OutboxRetentionResult = {
    on: cutoff !== null,
    batches: 0,
    scanned: 0,
    deleted: 0,
    finished: true,
  };
  if (cutoff === null) return result;
  const batchSize = options.batchSize ?? OUTBOX_RETENTION_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000)
    throw new RangeError('Outbox retention batch size must be 1 to 10000');
  const budgetMs = options.budgetMs ?? OUTBOX_RETENTION_BUDGET_MS;
  let after: string | null = null;
  for (;;) {
    if (options.clock.now().getTime() - started.getTime() >= budgetMs) {
      result.finished = false;
      return result;
    }
    const page: RawBuilder<unknown> =
      after === null
        ? sql`SELECT id FROM outbox_events ORDER BY id LIMIT ${batchSize}`
        : sql`SELECT id FROM outbox_events WHERE id > ${after}::uuid ORDER BY id LIMIT ${batchSize}`;
    const batch: QueryResult<BatchRow> = await sql<BatchRow>`
      WITH page AS (${page}),
      gone AS (
        DELETE FROM outbox_events e
        USING page
        WHERE e.id = page.id
          AND e.dead_at IS NULL
          AND e.published_at IS NOT NULL
          AND e.published_at < ${cutoff}
          AND e.created_at < ${cutoff}
          AND NOT (
            e.event_type IN (${sql.join(ORDER_JOB_EVENT_TYPES)})
            AND EXISTS (
              SELECT 1 FROM orders o
              WHERE o.id = CASE WHEN e.payload->>'orderId' ~ ${UUID}
                                THEN (e.payload->>'orderId')::uuid END
                AND o.fulfillment_status NOT IN (${sql.join(FINISHED_ORDER_STATUSES)})
            )
          )
        RETURNING e.id
      )
      SELECT (SELECT count(*) FROM page)::int AS scanned,
             (SELECT count(*) FROM gone)::int AS deleted,
             (SELECT id::text FROM page ORDER BY id DESC LIMIT 1) AS last
    `.execute(db);
    const row: BatchRow | undefined = batch.rows[0];
    if (row === undefined || row.scanned === 0) return result;
    result.batches++;
    result.scanned += row.scanned;
    result.deleted += row.deleted;
    options.onBatch?.({ scanned: row.scanned, deleted: row.deleted });
    if (row.scanned < batchSize || row.last === null) return result;
    after = row.last;
  }
}
