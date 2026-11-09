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
