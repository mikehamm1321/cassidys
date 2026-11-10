/**
 * Background checkout recovery (M6-T03a2b5b). Every pass asks the gateway which
 * attempts still need work (reserved attempts, and finished ones still holding their
 * reader) and advances each one on its saved, already-authorized intent.
 *
 * What a pass may send is exactly what staff already authorized: the intent's CREATE
 * and first presentation when they never went out, the presentation a saved staff retry
 * request asked for, a capture of an authorization, and a cancellation staff requested.
 * It never decides on its own to present a declined card again or to cancel anything.
 *
 * Attempts that wait on a person (declined, exception, configuration) back off per
 * attempt, doubling up to `maxBackoffMs` (60 s); transient ones (unknown outcome, a busy
 * reader, a finished payment whose reader is not released yet) back off at most
 * `transientMaxMs` (8 s) so a live checkout books quickly once
 * the network or reader is back. `reset(id)` puts an attempt back on the fast path after
 * a staff action. Pending attempts are walked a page at a time with a cursor that wraps,
 * so attempts that never record an observation cannot crowd newer checkouts out. One pass at a time (single flight). An
 * error in one attempt is reported and the pass moves on; an error listing attempts
 * skips the pass. The gateway's journal leases keep two hub processes from sending the
 * same operation twice.
 */
export interface CheckoutRecoveryTarget {
  /** Up to `limit` attempt ids after `after` (ascending), or from the start without it. */
  pending(limit: number, after?: string): Promise<string[]>;
  advance(attemptId: string): Promise<{ state: string; readerReleased?: boolean }>;
}

export interface CheckoutRecoveryOptions {
  target: CheckoutRecoveryTarget;
  /** Pause between passes. */
  intervalMs?: number;
  /** Longest pause for one attempt that waits on a person. */
  maxBackoffMs?: number;
  /** Longest pause after an unknown outcome or a busy reader. */
  transientMaxMs?: number;
  /** Attempts per pass. */
  pageSize?: number;
  /** Time source in ms (tests). */
  now?: () => number;
  onError?: (error: unknown, attemptId: string | null) => void;
  /** Each attempt's state after a pass, for logs and tests. */
  onAdvanced?: (attemptId: string, state: string) => void;
  /** Step states that wait on a person or a slow provider (default: checkout's). */
  quietStates?: ReadonlySet<string>;
  /** Step states that usually clear on their own soon (default: checkout's). */
  transientStates?: ReadonlySet<string>;
}

/** States that change only when someone acts (or after reconciliation), not by polling. */
const QUIET_STATES = new Set(['DECLINED', 'EXCEPTION', 'CONFIGURATION_REQUIRED']);
/** A payment that is over; only its reader may still be held. */
const FINISHED_STATES = new Set(['CAPTURED', 'CANCELLED']);
/** States that usually clear on their own soon (network back, reader released). */
const TRANSIENT_STATES = new Set(['READER_BUSY', 'UNKNOWN']);

export class CheckoutRecoveryScheduler {
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly transientMaxMs: number;
  private readonly pageSize: number;
  private readonly now: () => number;
  private readonly quietStates: ReadonlySet<string>;
  private readonly transientStates: ReadonlySet<string>;
  private cursor: string | undefined;
  private readonly quiet = new Map<string, { dueAt: number; delayMs: number }>();
  private running = false;
  private loop: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wake: (() => void) | undefined;

  constructor(private readonly options: CheckoutRecoveryOptions) {
    this.intervalMs = options.intervalMs ?? 2_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.transientMaxMs = options.transientMaxMs ?? 8_000;
    this.pageSize = options.pageSize ?? 100;
    this.now = options.now ?? Date.now;
    this.quietStates = options.quietStates ?? QUIET_STATES;
    this.transientStates = options.transientStates ?? TRANSIENT_STATES;
  }

  /** One pass over the next page of pending attempts that are due. Returns how many were advanced. */
  async runOnce(): Promise<number> {
    let ids: string[];
    try {
      ids = await this.options.target.pending(this.pageSize, this.cursor);
    } catch (error) {
      this.options.onError?.(error, null);
      return 0;
    }
    // A short page means the end of the set: start from the beginning next pass.
    const lastId = ids.at(-1);
    if (this.cursor === undefined && ids.length < this.pageSize)
      for (const id of this.quiet.keys()) if (!ids.includes(id)) this.quiet.delete(id);
    this.cursor = ids.length < this.pageSize ? undefined : lastId;
    let advanced = 0;
    for (const id of ids) {
      if (!this.running && this.loop !== undefined) break;
      const backoff = this.quiet.get(id);
      if (backoff !== undefined && backoff.dueAt > this.now()) continue;
      try {
        const step = await this.options.target.advance(id);
        advanced += 1;
        this.options.onAdvanced?.(id, step.state);
        // A finished payment that still holds its reader (M6-T10b: it may for a long time
        // when the reader is off) is looked at like a transient outcome, not every pass:
        // each look reads the reader at Stripe and saves the reading.
        const held = step.readerReleased === false && FINISHED_STATES.has(step.state);
        const cap = this.quietStates.has(step.state)
          ? this.maxBackoffMs
          : held || this.transientStates.has(step.state)
            ? this.transientMaxMs
            : 0;
        if (cap > 0) {
          const delayMs = Math.min(
            cap,
            backoff === undefined ? this.intervalMs * 2 : backoff.delayMs * 2,
          );
          this.quiet.set(id, { dueAt: this.now() + delayMs, delayMs });
        } else this.quiet.delete(id);
      } catch (error) {
        this.options.onError?.(error, id);
      }
    }
    return advanced;
  }

  /** Back to the fast path, e.g. right after staff retried or cancelled this attempt. */
  reset(attemptId: string): void {
    this.quiet.delete(attemptId);
    this.poke();
  }

  /** Start the loop; resolves when stop() has let it finish. */
  start(): Promise<void> {
    if (this.loop !== undefined) return this.loop;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        await this.runOnce();
        // stop() may have run while the pass was awaited.
        if (this.stopped()) break;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          this.timer = setTimeout(resolve, this.intervalMs);
        });
      }
    })().finally(() => {
      this.loop = undefined;
    });
    return this.loop;
  }

  private stopped(): boolean {
    return !this.running;
  }

  /** Run a pass now instead of waiting for the interval. */
  poke(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.poke();
    await this.loop;
  }
}
