/**
 * Is the shop's internet up? (BLUEPRINT §5.2, ADR-0009.) Card payments, the owner's phone
 * alerts and the off-site backup need it; ordering, printing and the kitchen do not. The hub
 * asks one outside address every `intervalMs`: any HTTP answer at all means the internet is
 * up (the address may well answer 401 or 404); no answer within `timeoutMs` counts as a
 * failure, and two failures in a row mean it is down (one lost packet is not an outage). One
 * answer brings it back up. Outbound only, no data sent, no key.
 */
export type InternetState = 'up' | 'down' | 'unknown' | 'off';

export interface InternetMonitorOptions {
  /** The address to ask; undefined switches the check off (tests, or a hub told not to). */
  url: string | undefined;
  intervalMs?: number;
  timeoutMs?: number;
  /** Consecutive failures before "down". */
  failuresToDown?: number;
  fetchImpl?: typeof fetch;
  onChange?: (state: InternetState) => void;
}

export class InternetMonitor {
  private current: InternetState;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly failuresToDown: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: InternetMonitorOptions) {
    this.current = options.url === undefined ? 'off' : 'unknown';
    this.intervalMs = options.intervalMs ?? 30_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.failuresToDown = options.failuresToDown ?? 2;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get state(): InternetState {
    return this.current;
  }

  /** One check now; resolves with the state after it. */
  async check(): Promise<InternetState> {
    const { url } = this.options;
    if (url === undefined) return this.current;
    let answered: boolean;
    try {
      const response = await this.fetchImpl(url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      // Drain nothing: HEAD has no body. Any status is an answer from the internet.
      answered = response.status > 0 || response.type === 'opaqueredirect';
    } catch {
      answered = false;
    }
    if (answered) {
      this.failures = 0;
      this.set('up');
    } else {
      this.failures++;
      if (this.failures >= this.failuresToDown) this.set('down');
    }
    return this.current;
  }

  start(): void {
    if (this.options.url === undefined || this.timer !== undefined) return;
    // Each start is a run of its own; a stop ends it, even with a check still in flight, so a
    // stop then start never leaves two loops (review finding).
    const run = ++this.run;
    const tick = () => {
      void this.check().finally(() => {
        if (this.run === run && this.timer !== undefined)
          this.timer = setTimeout(tick, this.intervalMs).unref();
      });
    };
    this.timer = setTimeout(tick, 0).unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.run++;
  }

  private run = 0;

  private set(next: InternetState): void {
    if (next === this.current) return;
    this.current = next;
    this.options.onChange?.(next);
  }
}
