/**
 * The Friday-rush clock: shop time that runs `factor` times faster than the wall clock, plus
 * forward jumps (the wind-down skips ahead to the scheduled orders). The hub process and the
 * load runner each build one from the same four numbers, so both read the same shop time
 * without messages between them; a restarted hub is handed the current numbers. It only
 * ever moves forward. Test harness only: the product reads time through its injected Clock.
 */
export interface SimClockState {
  /** Shop time at the start, ms since the epoch. */
  baseMs: number;
  /** Wall-clock ms at the start. */
  realBaseMs: number;
  /** Shop seconds per wall-clock second. */
  factor: number;
  /** Forward jumps so far, shop ms. */
  offsetMs: number;
}

export class SimClock {
  private state: SimClockState;
  constructor(
    state: SimClockState,
    private readonly wall: () => number = Date.now,
  ) {
    if (!(state.factor > 0)) throw new RangeError('The clock factor must be positive');
    this.state = { ...state };
  }

  nowMs(): number {
    const s = this.state;
    return Math.floor(s.baseMs + (this.wall() - s.realBaseMs) * s.factor + s.offsetMs);
  }
  now(): Date {
    return new Date(this.nowMs());
  }
  nowIso(): string {
    return this.now().toISOString();
  }
  get factor(): number {
    return this.state.factor;
  }
  /** Shop minutes since the start of the run. */
  minutes(): number {
    return (this.nowMs() - this.state.baseMs) / 60_000;
  }
  /** Skip ahead (never back). */
  jump(ms: number): void {
    if (ms < 0) throw new RangeError('The clock only moves forward');
    this.state.offsetMs += Math.ceil(ms);
  }
  /** Follow another clock's jumps (the hub process is told the runner's offset). */
  syncOffset(offsetMs: number): void {
    if (offsetMs > this.state.offsetMs) this.state.offsetMs = offsetMs;
  }
  /** Wall-clock ms until shop time reaches `atMs` (0 if it already has). */
  wallMsUntil(atMs: number): number {
    return Math.max(0, (atMs - this.nowMs()) / this.state.factor);
  }
  snapshot(): SimClockState {
    return { ...this.state };
  }
  toEnv(): Record<string, string> {
    return { LOAD_SIM_CLOCK: JSON.stringify(this.state) };
  }
  static fromEnv(env: Record<string, string | undefined>): SimClock {
    const raw = env['LOAD_SIM_CLOCK'];
    if (raw === undefined) throw new Error('LOAD_SIM_CLOCK is not set');
    return new SimClock(JSON.parse(raw) as SimClockState);
  }
}
