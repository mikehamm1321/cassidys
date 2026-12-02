import { createSafeLogger, type SafeLogger } from '@cassidys/database';
import { systemClock } from '@cassidys/domain';

/**
 * The worker service's logger (backlog 7). It wrote raw errors with console.error and
 * process.stderr, outside the hub's redaction. Now one JSON line per call, shaped like the
 * hub's pino lines, with the hub's own key list and error cleaning (shared from
 * packages/database/src/outbox/log.ts). Everything goes to stdout, as pino does; the hub's
 * service wrapper keeps that file.
 */
export function workerLogger(
  write: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
  now: () => Date = () => systemClock.now(),
): SafeLogger {
  return createSafeLogger({ service: 'cassidys-worker', write, now });
}
