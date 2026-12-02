/**
 * M10-T01: at most `limit` tries within `windowMs`; reaching it refuses all tries for
 * `blockMs`. A try is counted when it ARRIVES (tries sent at once cannot all slip in before
 * the first answers), and a successful one is given back. For the open pairing route,
 * where the only secret is a short-lived 6-digit code: ten tries in ten minutes, so a live
 * code cannot be guessed. In memory, like MinuteLimiter (a restart grants one more set).
 */
export class AttemptLimiter {
  private tries: number[] = [];
  private blockedUntil = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly blockMs: number,
    private readonly now: () => number,
  ) {}

  /** Take a try: undefined when allowed, or the seconds until tries are allowed again. */
  take(): number | undefined {
    const t = this.now();
    if (t < this.blockedUntil) return Math.ceil((this.blockedUntil - t) / 1000);
    this.tries = [...this.tries.filter((at) => at > t - this.windowMs), t];
    if (this.tries.length > this.limit) {
      this.blockedUntil = t + this.blockMs;
      this.tries = [];
      return Math.ceil(this.blockMs / 1000);
    }
    return undefined;
  }

  /** The try succeeded: it does not count against the limit. */
  giveBack(): void {
    this.tries.pop();
  }
}

/**
 * Risk R-13: a sliding one-minute window per key, so a runaway agent cannot flood the hub
 * with orders or quotes. In memory: one hub process serves the integration routes (the
 * pump lease keeps a single active hub), and a restart forgetting the window is harmless.
 */
export class MinuteLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number,
  ) {}

  /** Count one request for `key`; when over the limit, how long until one is allowed. */
  take(key: string): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => at > t - 60_000);
    if (recent.length >= this.perMinute) {
      const oldest = recent[0] ?? t;
      this.hits.set(key, recent);
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + 60_000 - t) / 1000)) };
    }
    recent.push(t);
    this.hits.set(key, recent);
    return { ok: true };
  }
}
