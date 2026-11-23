import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/**
 * Support S0 "hub hanging" (docs/specifications/SUPPORT_AGENTS.md §4.1): how late the hub's
 * own event loop runs. While the loop is held up (a long synchronous job, a stuck parse) the
 * hub answers nobody, terminals included. Node samples the loop every `resolutionMs`; the
 * numbers are whole milliseconds of lateness (the interval itself is taken off), over the
 * last full window and the one in progress, so a spike shows at once and is forgotten after
 * one quiet window. Reading it is a few arithmetic operations: health stays cheap.
 */
export interface EventLoopDelay {
  p50: number;
  p99: number;
  max: number;
}

/** What GET /v1/health reads; a fake in tests. */
export interface EventLoopDelaySource {
  start(): void;
  stop(): void;
  /** Null until the loop has been measured. */
  snapshot(): EventLoopDelay | null;
}

/** The part of Node's IntervalHistogram used here (values in nanoseconds). */
export interface DelayHistogram {
  enable(): boolean;
  disable(): boolean;
  reset(): void;
  percentile(percentile: number): number;
  readonly max: number;
  readonly count: number;
}

export interface EventLoopDelayOptions {
  resolutionMs?: number;
  windowMs?: number;
  createHistogram?: (resolutionMs: number) => DelayHistogram;
  /** Monotonic milliseconds (tests). */
  now?: () => number;
}

const NS_PER_MS = 1_000_000;

export class EventLoopDelayMonitor implements EventLoopDelaySource {
  private readonly resolutionMs: number;
  private readonly windowMs: number;
  private readonly histogram: DelayHistogram;
  private previous: EventLoopDelay | null = null;
  private timer: NodeJS.Timeout | undefined;
  private lastTurn = 0;
  private readonly now: () => number;

  constructor(options: EventLoopDelayOptions = {}) {
    this.resolutionMs = options.resolutionMs ?? 20;
    this.windowMs = options.windowMs ?? 60_000;
    this.histogram = (options.createHistogram ?? defaultHistogram)(this.resolutionMs);
    this.now = options.now ?? (() => performance.now());
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.histogram.enable();
    this.lastTurn = this.now();
    // unref: the window timer never keeps a closing hub (or a test run) alive.
    this.timer = setInterval(() => {
      // A reset drops the interval Node has not recorded yet, so a hold-up that ends just as
      // the window turns would be lost: this timer was held up by it too, so count its own
      // lateness as one more measurement.
      const at = this.now();
      const late = Math.max(0, Math.round(at - this.lastTurn - this.windowMs));
      this.lastTurn = at;
      this.rotate(late);
    }, this.windowMs).unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.histogram.disable();
  }

  /**
   * End the current window: it is kept for one more window, then forgotten. `lateMs`: how late
   * the window's own timer ran (see start).
   */
  rotate(lateMs = 0): void {
    const ended = this.read();
    this.previous =
      lateMs > 0 && (ended === null || lateMs > ended.max)
        ? { p50: ended?.p50 ?? 0, p99: ended?.p99 ?? 0, max: lateMs }
        : ended;
    this.histogram.reset();
  }

  snapshot(): EventLoopDelay | null {
    const current = this.read();
    const previous = this.previous;
    if (current === null) return previous;
    if (previous === null) return current;
    return {
      p50: Math.max(current.p50, previous.p50),
      p99: Math.max(current.p99, previous.p99),
      max: Math.max(current.max, previous.max),
    };
  }

  private read(): EventLoopDelay | null {
    if (this.histogram.count === 0) return null;
    const late = (ns: number) => Math.max(0, Math.round(ns / NS_PER_MS - this.resolutionMs));
    return {
      p50: late(this.histogram.percentile(50)),
      p99: late(this.histogram.percentile(99)),
      max: late(this.histogram.max),
    };
  }
}

function defaultHistogram(resolutionMs: number): DelayHistogram {
  return monitorEventLoopDelay({ resolution: resolutionMs });
}
