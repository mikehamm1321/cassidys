import type { Clock } from '@cassidys/domain';
import type { Db } from '../db';
import { OUTBOX_RETENTION_MIN_DAYS, pruneOutbox } from '../outbox/retention';
import { privacySweep } from './privacy';

/** The longest OUTBOX_RETENTION_DAYS the hub's own settings accept (apps/api config). */
const OUTBOX_RETENTION_MAX_DAYS = 3650;

/**
 * OUTBOX_RETENTION_DAYS as the hub reads it: unset, empty or 0 is off; otherwise a whole
 * number of days from 7 to 3650. Anything else is refused, so a typing mistake deletes nothing.
 */
export function outboxRetentionDaysFrom(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 0;
  const days = Number(value);
  if (
    !Number.isInteger(days) ||
    (days !== 0 && (days < OUTBOX_RETENTION_MIN_DAYS || days > OUTBOX_RETENTION_MAX_DAYS))
  )
    throw new RangeError(
      `OUTBOX_RETENTION_DAYS must be 0 (off) or ${String(OUTBOX_RETENTION_MIN_DAYS)} to ${String(OUTBOX_RETENTION_MAX_DAYS)}, not "${value}"`,
    );
  return days;
}

/**
 * `pnpm privacy:sweep`: by hand, what the hub does once a day. The privacy sweep (M10-T08),
 * then the queue retention (backlog 4), which the hub runs right after it and this command
 * used to leave out. Both settings are read before anything is deleted. Returns what to
 * print: counts only, never a row.
 */
export async function privacySweepCommand(
  db: Db,
  env: Record<string, string | undefined>,
  clock: Clock,
): Promise<string> {
  const days = Number(env['PRIVACY_CALLER_RETENTION_DAYS'] ?? '90');
  const queueDays = outboxRetentionDaysFrom(env['OUTBOX_RETENTION_DAYS']);
  const result = await privacySweep(db, { now: clock.now(), callerRetentionDays: days });
  const queue = await pruneOutbox(db, { clock, retentionDays: queueDays });
  return (
    `privacy sweep (caller records older than ${String(days)} days): ` +
    `${String(result.callerIdDeleted)} caller-ID entries deleted, ` +
    `${String(result.aiCallersCleared)} AI callers cleared, ` +
    `${String(result.geocodesDeleted)} stale map lookups and ` +
    `${String(result.retryAnswersDeleted)} expired retry answers deleted, ` +
    `${String(result.planningNotesCleared)} old shift-plan notes cleared, ` +
    `${String(result.supportIncidentsDeleted)} old resolved support incidents deleted\n` +
    (queue.on
      ? `queue retention (sent messages older than ${String(queueDays)} days): ` +
        `${String(queue.deleted)} deleted of ${String(queue.scanned)} looked at` +
        `${queue.finished ? '' : '; out of time, the next run carries on'}\n`
      : 'queue retention: off (OUTBOX_RETENTION_DAYS is not set), nothing deleted\n')
  );
}
