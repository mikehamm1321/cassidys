import { pruneOutbox, type Db, type OutboxRetentionResult } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';

export interface RetentionLog {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/**
 * Backlog 4: the daily outbox retention run, beside the privacy sweep. Off (no query, no line)
 * unless OUTBOX_RETENTION_DAYS is set. One line a run, counts only: no row, payload or id.
 * Never throws: a failed run is logged and the next day's run tries again.
 */
export async function runOutboxRetention(
  db: Db,
  options: { clock: Clock; retentionDays: number; log: RetentionLog },
): Promise<OutboxRetentionResult | undefined> {
  if (options.retentionDays === 0) return undefined;
  try {
    const result = await pruneOutbox(db, {
      clock: options.clock,
      retentionDays: options.retentionDays,
    });
    options.log.info(
      {
        days: options.retentionDays,
        deleted: result.deleted,
        scanned: result.scanned,
        batches: result.batches,
        finished: result.finished,
      },
      'outbox retention',
    );
    return result;
  } catch (error) {
    options.log.error({ err: error }, 'outbox retention failed');
    return undefined;
  }
}
