import { sql, type Kysely, type Transaction } from 'kysely';
import type { Db } from '../db';
import type { Database } from '../schema';

/** Either the pool or a transaction; enqueue inside the business transaction for atomicity. */
export type Executor = Db | Transaction<Database> | Kysely<Database>;

export interface OutboxEvent {
  id: string;
  locationId: string;
  topic: string;
  eventType: string;
  payload: unknown;
  attempts: number;
  createdAt: Date;
  availableAt: Date;
}

export interface EnqueueInput {
  id: string;
  locationId: string;
  topic: string;
  eventType: string;
  payload: unknown;
  /** Deliver no earlier than this (scheduled work). Defaults to now. */
  availableAt?: Date;
}

export interface ClaimOptions {
  workerId: string;
  now: Date;
  batchSize: number;
  /** A claim older than this is considered abandoned (worker crashed) and may be re-claimed. */
  lockTimeoutMs: number;
}

export interface FailOptions {
  now: Date;
  error: string;
  /** Attempts so far including this one. */
  attempts: number;
  maxAttempts: number;
  /** Delay before the next attempt; ignored when the event goes to the dead letter. */
  retryDelayMs: number;
}

/**
 * Durable, transactional outbox over `outbox_events` (BLUEPRINT §4 principle 6;
 * M1-T10). Rows are written in the same transaction as the business change
 * that caused them, then delivered at least once by OutboxWorker. Consumers
 * must be idempotent (events carry stable UUIDv7 ids).
 */
export class OutboxQueue {
  /** Insert an event. Pass the transaction of the business write so both commit or neither. */
  static async enqueue(executor: Executor, input: EnqueueInput): Promise<void> {
    await executor
      .insertInto('outbox_events')
      .values({
        id: input.id,
        location_id: input.locationId,
        topic: input.topic,
        event_type: input.eventType,
        payload: JSON.stringify(input.payload ?? null),
        ...(input.availableAt === undefined ? {} : { available_at: input.availableAt }),
        last_error: null,
        locked_by: null,
        locked_at: null,
        published_at: null,
        dead_at: null,
      })
      .execute();
  }

  constructor(private readonly db: Db) {}

  /**
   * Atomically claim up to `batchSize` deliverable events for `workerId`.
   * `FOR UPDATE SKIP LOCKED` lets several workers poll the same table without
   * handing the same row to two of them; the lock columns make a crashed
   * worker's claims expire after `lockTimeoutMs`.
   */
  async claimBatch(options: ClaimOptions): Promise<OutboxEvent[]> {
    const { workerId, now, batchSize, lockTimeoutMs } = options;
    const staleBefore = new Date(now.getTime() - lockTimeoutMs);
    return this.db.transaction().execute(async (trx) => {
      const rows = await trx
        .selectFrom('outbox_events')
        .select([
          'id',
          'location_id',
          'topic',
          'event_type',
          'payload',
          'attempts',
          'created_at',
          'available_at',
        ])
        .where('published_at', 'is', null)
        .where('dead_at', 'is', null)
        .where('available_at', '<=', now)
        .where((eb) => eb.or([eb('locked_at', 'is', null), eb('locked_at', '<', staleBefore)]))
        .orderBy('created_at')
        .orderBy('id')
        .limit(batchSize)
        .forUpdate()
        .skipLocked()
        .execute();
      if (rows.length === 0) return [];
      await trx
        .updateTable('outbox_events')
        .set({ locked_by: workerId, locked_at: now })
        .where(
          'id',
          'in',
          rows.map((r) => r.id),
        )
        .execute();
      return rows.map((r) => ({
        id: r.id,
        locationId: r.location_id,
        topic: r.topic,
        eventType: r.event_type,
        payload: r.payload,
        attempts: r.attempts,
        createdAt: r.created_at,
        availableAt: r.available_at,
      }));
    });
  }

  async markPublished(id: string, now: Date): Promise<void> {
    await this.db
      .updateTable('outbox_events')
      .set({ published_at: now, locked_by: null, locked_at: null })
      .where('id', '=', id)
      .execute();
  }

  /** Record a failed attempt: schedule a retry, or dead-letter after `maxAttempts`. */
  async markFailed(id: string, options: FailOptions): Promise<'retry' | 'dead'> {
    const dead = options.attempts >= options.maxAttempts;
    await this.db
      .updateTable('outbox_events')
      .set({
        attempts: options.attempts,
        last_error: options.error.slice(0, 2000),
        locked_by: null,
        locked_at: null,
        ...(dead
          ? { dead_at: options.now }
          : { available_at: new Date(options.now.getTime() + options.retryDelayMs) }),
      })
      .where('id', '=', id)
      .execute();
    return dead ? 'dead' : 'retry';
  }

  /**
   * Counts for health and the manager console. Reads pending rows through
   * `outbox_events_pending_idx` and dead ones through `outbox_events_dead_idx`, never the
   * published rows, which are nearly the whole table. Published rows are not counted: no
   * caller shows them. `locked` keeps its old meaning (claimed and not published), so a dead
   * row still holding a claim (one the restore step held) counts, found through the dead index.
   */
  async stats(_now?: Date): Promise<{ pending: number; dead: number; locked: number }> {
    const result = await sql<{
      pending: number;
      locked_pending: number;
      dead: number;
      locked_dead: number;
    }>`
      SELECT p.pending, p.locked_pending, d.dead, d.locked_dead
      FROM (
        SELECT count(*)::int AS pending,
               (count(*) FILTER (WHERE locked_at IS NOT NULL))::int AS locked_pending
        FROM outbox_events WHERE published_at IS NULL AND dead_at IS NULL
      ) p,
      (
        SELECT count(*)::int AS dead,
               (count(*) FILTER (WHERE locked_at IS NOT NULL AND published_at IS NULL))::int
                 AS locked_dead
        FROM outbox_events WHERE dead_at IS NOT NULL
      ) d`.execute(this.db);
    const row = result.rows[0];
    if (row === undefined) throw new Error('Outbox counts unreadable');
    return {
      pending: row.pending,
      dead: row.dead,
      locked: row.locked_pending + row.locked_dead,
    };
  }
}
