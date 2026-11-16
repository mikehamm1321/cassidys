import {
  OutboxPump,
  OutboxQueue,
  OutboxWorker,
  type Db,
  type SafeLogger,
} from '@cassidys/database';
import type { Clock } from '@cassidys/domain';

/** Topics the API's in-process pump owns because the WebSocket hub lives there. */
const REALTIME_PREFIXES = new Set(['orders', 'kitchen', 'dispatch', 'printers', 'system']);

export interface OutboxRunnerOptions {
  db: Db;
  clock: Clock;
  log: SafeLogger;
  workerId: string;
  pollMs: number;
  batchSize: number;
  /** Timer seams for tests (see OutboxPump). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The worker service's outbox loop (backlog 7): the hub's OutboxPump driving the database
 * worker, so a database outage gives growing waits (up to 10 s) and a few log lines through
 * the redacting logger, not a console.error line every poll.
 */
export function createOutboxRunner(options: OutboxRunnerOptions): OutboxPump {
  const { log } = options;
  const worker = new OutboxWorker({
    queue: new OutboxQueue(options.db),
    clock: options.clock,
    workerId: options.workerId,
    pollMs: options.pollMs,
    batchSize: options.batchSize,
    onError: ({ event, error, outcome }) => {
      log.error({ err: error, eventId: event.id, topic: event.topic, outcome }, 'outbox');
    },
  });
  // Everything is logged until its real handler exists (print: M4, cloud: M8).
  worker.register('*', (event) => {
    const prefix = event.topic.split('.')[0] ?? '';
    if (REALTIME_PREFIXES.has(prefix)) {
      throw new Error(`topic ${event.topic} is handled by the API's realtime pump, not the worker`);
    }
    log.warn(
      { topic: event.topic, eventType: event.eventType, eventId: event.id },
      'worker: no handler yet',
    );
    throw new Error(`No handler registered for topic ${event.topic}`);
  });
  return new OutboxPump({
    worker,
    clock: options.clock,
    log,
    pollMs: options.pollMs,
    failedMessage: 'outbox poll failed; background jobs wait until it recovers',
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
  });
}
