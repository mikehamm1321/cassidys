import type { Clock } from '@cassidys/domain';
import type { OutboxEvent, OutboxQueue } from './queue';

export type OutboxHandler = (event: OutboxEvent) => Promise<void> | void;

export interface OutboxWorkerOptions {
  queue: OutboxQueue;
  clock: Clock;
  workerId: string;
  /** Idle poll interval. A non-empty batch re-polls immediately. */
  pollMs?: number;
  batchSize?: number;
  /** Claims older than this are re-claimable (crashed worker). Keep it longer than any handler. */
  lockTimeoutMs?: number;
  maxAttempts?: number;
  backoff?: BackoffPolicy;
  /** Called on handler failures and dead letters. Defaults to console.error. */
  onError?: (info: { event: OutboxEvent; error: unknown; outcome: 'retry' | 'dead' }) => void;
  /**
   * Checked before each claim: false means another process runs this job (risk R-09, a
   * HubLease), so this one claims nothing and waits.
   */
  gate?: () => Promise<boolean>;
}

export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 1000, maxMs: 5 * 60 * 1000 };

/** Exponential: base, 2·base, 4·base, … capped at max. attempt is 1-based. */
export function backoffMs(attempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF): number {
  const exp = Math.max(0, attempt - 1);
  return Math.min(policy.maxMs, policy.baseMs * 2 ** exp);
}

/**
 * Polls the outbox and dispatches events to handlers by topic (exact topic
 * first, then the prefix before the first dot, then '*'). At-least-once:
 * a handler that throws is retried with exponential backoff until
 * `maxAttempts`, then the event is dead-lettered for the manager console.
 */
export class OutboxWorker {
  private readonly queue: OutboxQueue;
  private readonly clock: Clock;
  private readonly workerId: string;
  private readonly pollMs: number;
  private readonly batchSize: number;
  private readonly lockTimeoutMs: number;
  private readonly gate: (() => Promise<boolean>) | undefined;
  private readonly maxAttempts: number;
  private readonly backoff: BackoffPolicy;
  private readonly onError: NonNullable<OutboxWorkerOptions['onError']>;
  private readonly handlers = new Map<string, OutboxHandler>();
  private running = false;
  private current: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(options: OutboxWorkerOptions) {
    this.queue = options.queue;
    this.clock = options.clock;
    this.workerId = options.workerId;
    this.pollMs = options.pollMs ?? 250;
    this.batchSize = options.batchSize ?? 50;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 60_000;
    this.gate = options.gate;
    this.maxAttempts = options.maxAttempts ?? 10;
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.onError =
      options.onError ??
      (({ event, error, outcome }) => {
        console.error(`[outbox] ${outcome} ${event.topic}/${event.eventType} ${event.id}:`, error);
      });
  }

  /** Register a handler for an exact topic, a prefix ("orders"), or "*" for everything. */
  register(topicOrPrefix: string, handler: OutboxHandler): this {
    this.handlers.set(topicOrPrefix, handler);
    return this;
  }

  resolveHandler(topic: string): OutboxHandler | undefined {
    const exact = this.handlers.get(topic);
    if (exact !== undefined) return exact;
    const dot = topic.indexOf('.');
    const prefix = dot === -1 ? topic : topic.slice(0, dot);
    return this.handlers.get(prefix) ?? this.handlers.get('*');
  }

  /** Claim and process one batch. Returns how many events were claimed. */
  async runOnce(): Promise<number> {
    if (this.gate !== undefined && !(await this.gate())) return 0;
    const now = this.clock.now();
    const batch = await this.queue.claimBatch({
      workerId: this.workerId,
      now,
      batchSize: this.batchSize,
      lockTimeoutMs: this.lockTimeoutMs,
    });
    for (const event of batch) {
      await this.process(event);
    }
    return batch.length;
  }

  private async process(event: OutboxEvent): Promise<void> {
    const handler = this.resolveHandler(event.topic);
    try {
      if (handler === undefined) throw new Error(`No outbox handler for topic ${event.topic}`);
      await handler(event);
      await this.queue.markPublished(event.id, this.clock.now());
    } catch (error) {
      const attempts = event.attempts + 1;
      const outcome = await this.queue.markFailed(event.id, {
        now: this.clock.now(),
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        attempts,
        maxAttempts: this.maxAttempts,
        retryDelayMs: backoffMs(attempts, this.backoff),
      });
      this.onError({ event, error, outcome });
    }
  }

  /** Run until stop(). Resolves when the loop has exited. */
  start(): Promise<void> {
    if (this.current !== undefined) return this.current;
    this.running = true;
    this.current = this.loop().finally(() => {
      this.current = undefined;
    });
    return this.current;
  }

  /** Ask the loop to exit after the current batch and wait for it. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.current;
  }

  /**
   * Nudge the loop to poll now (e.g. right after enqueueing in-process). A nudge that
   * arrives while a poll is already running is remembered: that poll may have looked before
   * the new event was saved, so the loop polls once more instead of sleeping.
   */
  poke(): void {
    this.nudged = true;
    this.wake?.();
  }
  private nudged = false;

  /** Read through a method so TypeScript does not narrow `running` across awaits. */
  private stopRequested(): boolean {
    return !this.running;
  }
  private wasNudged(): boolean {
    return this.nudged;
  }

  private async loop(): Promise<void> {
    while (!this.stopRequested()) {
      let processed = 0;
      // Anything saved before this point is seen by the poll that starts now.
      this.nudged = false;
      try {
        processed = await this.runOnce();
      } catch (error) {
        // Database unreachable, etc. Log and back off a poll interval.
        console.error('[outbox] poll failed:', error);
      }
      if (this.stopRequested()) break;
      if (processed === 0 && !this.wasNudged()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.wake = undefined;
            resolve();
          }, this.pollMs);
          this.wake = () => {
            clearTimeout(timer);
            this.wake = undefined;
            resolve();
          };
        });
      }
    }
  }
}
