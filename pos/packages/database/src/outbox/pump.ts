import type { Clock } from '@cassidys/domain';
import type { OutboxHandler, OutboxWorker } from './worker';

/**
 * The few logger calls the pump makes. The hub's pino logger fits (its `err` serializer
 * cleans); so does the worker service's `createSafeLogger` (./log).
 */
export interface PumpLogger {
  error(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

export const PUMP_FAILED_MESSAGE = 'outbox poll failed; screens will update when it recovers';

export interface OutboxPumpOptions {
  /** Claims and handles one batch (`OutboxWorker.runOnce`); throws when the poll itself fails. */
  worker: Pick<OutboxWorker, 'runOnce' | 'register'>;
  clock: Clock;
  log: PumpLogger;
  /** The first failure's line. Defaults to the hub's (its pump drives the screens). */
  failedMessage?: string;
  /** Idle poll interval. A non-empty batch re-polls at once. */
  pollMs?: number;
  /** Longest wait between polls while polling keeps failing. */
  maxBackoffMs?: number;
  /** While polling keeps failing, at most one "still failing" line per this long. */
  repeatLogMs?: number;
  /** Timer seams for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The outbox pump loop of the hub and of the worker service (wave 24 review; moved here from
 * apps/api in wave 25 so services/worker can use it too). OutboxWorker's own loop logs every
 * failed poll with console.error, four times a second through a database outage, bypassing
 * log redaction. This loop drives the same worker's `runOnce` and:
 * - logs through the caller's logger, so the error is cleaned by its `safeErrorLog`;
 * - after a failed poll waits longer each time (poll interval, doubled, up to 10 s);
 * - logs the first failure, then at most one line a minute while it lasts, then one
 *   "recovered after N seconds" line.
 */
export class OutboxPump {
  private readonly worker: OutboxPumpOptions['worker'];
  private readonly clock: Clock;
  private readonly log: PumpLogger;
  private readonly failedMessage: string;
  private readonly pollMs: number;
  private readonly maxBackoffMs: number;
  private readonly repeatLogMs: number;
  private readonly setTimer: NonNullable<OutboxPumpOptions['setTimer']>;
  private readonly clearTimer: NonNullable<OutboxPumpOptions['clearTimer']>;
  private running = false;
  private current: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private nudged = false;
  /** The outage in progress, if any. */
  private failing: { since: number; count: number; loggedAt: number } | undefined;

  constructor(options: OutboxPumpOptions) {
    this.worker = options.worker;
    this.clock = options.clock;
    this.log = options.log;
    this.failedMessage = options.failedMessage ?? PUMP_FAILED_MESSAGE;
    this.pollMs = options.pollMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 10_000;
    this.repeatLogMs = options.repeatLogMs ?? 60_000;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
  }

  /** Register a handler for an exact topic, a prefix ("orders"), or "*" (see OutboxWorker). */
  register(topicOrPrefix: string, handler: OutboxHandler): this {
    this.worker.register(topicOrPrefix, handler);
    return this;
  }

  /**
   * One poll. Returns how long to wait before the next: 0 after a non-empty batch or a nudge,
   * the poll interval when idle, a growing back-off while polls fail.
   */
  async step(): Promise<number> {
    // Anything saved before this point is seen by the poll that starts now.
    this.nudged = false;
    let processed: number;
    try {
      processed = await this.worker.runOnce();
    } catch (error) {
      return this.failed(error);
    }
    this.recovered();
    return processed > 0 || this.wasNudged() ? 0 : this.pollMs;
  }

  private failed(error: unknown): number {
    const now = this.clock.now().getTime();
    if (this.failing === undefined) {
      this.failing = { since: now, count: 1, loggedAt: now };
      this.log.error({ err: error }, this.failedMessage);
    } else {
      this.failing.count++;
      if (now - this.failing.loggedAt >= this.repeatLogMs) {
        this.failing.loggedAt = now;
        this.log.error(
          {
            err: error,
            failures: this.failing.count,
            seconds: Math.floor((now - this.failing.since) / 1000),
          },
          'outbox poll still failing',
        );
      }
    }
    const doublings = Math.min(this.failing.count - 1, 16);
    return Math.min(this.maxBackoffMs, this.pollMs * 2 ** doublings);
  }

  private recovered(): void {
    if (this.failing === undefined) return;
    const seconds = Math.floor((this.clock.now().getTime() - this.failing.since) / 1000);
    this.log.info(
      { seconds, failures: this.failing.count },
      `outbox poll recovered after ${String(seconds)} seconds`,
    );
    this.failing = undefined;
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
   * Poll now (right after a change committed). A nudge during a poll is remembered: that
   * poll may have looked before the new event was saved, so the loop polls once more.
   */
  poke(): void {
    this.nudged = true;
    this.wake?.();
  }

  /** Read through a method so TypeScript does not narrow `running` across awaits. */
  private stopRequested(): boolean {
    return !this.running;
  }
  private wasNudged(): boolean {
    return this.nudged;
  }

  private async loop(): Promise<void> {
    while (!this.stopRequested()) {
      const wait = await this.step();
      if (this.stopRequested()) break;
      if (wait > 0) await this.sleep(wait);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = this.setTimer(() => {
        this.wake = undefined;
        resolve();
      }, ms);
      this.wake = () => {
        this.clearTimer(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }
}
